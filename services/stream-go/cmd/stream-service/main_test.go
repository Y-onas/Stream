package main

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"flag"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/gotd/td/tgerr"
	"streamweb/internal/catalogue"
	"streamweb/internal/config"
	"streamweb/internal/playback"
	"streamweb/internal/streaming"
)

func TestSourceCooldownDoesNotBlockSeekAfterOneFailedRead(t *testing.T) {
	for _, tc := range []struct {
		err        error
		duringRead bool
		want       string
	}{
		{streaming.ErrUnavailable, true, ""},
		{streaming.ErrRateLimited, true, ""},
		{context.DeadlineExceeded, false, ""},
		{streaming.ErrUnavailable, false, "TEMPORARY_UNAVAILABLE"},
		{streaming.ErrNotFound, true, "PERMANENT_UNAVAILABLE"},
		{streaming.ErrUnsupported, false, "PERMANENT_UNAVAILABLE"},
	} {
		if got := sourceFailureStatus(tc.err, tc.duringRead, true); got != tc.want {
			t.Errorf("error %v duringRead=%t: status %q, want %q", tc.err, tc.duringRead, got, tc.want)
		}
	}
}

func TestProbeFailureDoesNotDisablePlayback(t *testing.T) {
	for err, want := range map[error]string{
		streaming.ErrUnavailable: "",
		streaming.ErrRateLimited: "TEMPORARY_UNAVAILABLE",
		streaming.ErrNotFound:    "PERMANENT_UNAVAILABLE",
	} {
		if got := sourceFailureStatus(err, false, false); got != want {
			t.Errorf("probe error %v: got %q, want %q", err, got, want)
		}
	}
}

func TestPortConflictFailsBeforeTelegramStarts(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	directory := t.TempDir()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	public, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(directory, "public.pem")
	if err := os.WriteFile(keyPath, pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: public}), 0600); err != nil {
		t.Fatal(err)
	}
	for name, value := range map[string]string{
		"TELEGRAM_API_ID": "12345", "TELEGRAM_API_HASH": strings.Repeat("a", 32),
		"TELEGRAM_SOURCE": "Fixture channel", "USER_NAME": "",
		"STREAM_SERVICE_TOKEN": strings.Repeat("s", 32), "STREAM_LISTEN": listener.Addr().String(),
		"CATALOGUE_PATH": filepath.Join(directory, "catalogue.json"), "PLAYBACK_PUBLIC_KEY_PATH": keyPath,
		"PLAYBACK_PREVIOUS_KEYS_PATH": "", "PLAYBACK_KEY_ID": "", "PLAYBACK_CHECK_INTERVAL": "15s",
		"PLAYBACK_CLOCK_TOLERANCE": "30s", "SYNC_INTERVAL": "30s",
		"TELEGRAM_FILE_CONNECTIONS": "32",
	} {
		t.Setenv(name, value)
	}
	oldFlags, oldArgs := flag.CommandLine, os.Args
	t.Cleanup(func() { flag.CommandLine, os.Args = oldFlags, oldArgs })
	flag.CommandLine = flag.NewFlagSet("stream-service", flag.ContinueOnError)
	os.Args = []string{"stream-service", "-env", filepath.Join(directory, "missing.env")}
	err = run()
	var invalid config.ValidationError
	if !errors.As(err, &invalid) || !strings.Contains(invalid.Error(), "STREAM_LISTEN cannot be opened") {
		t.Fatalf("expected a safe port configuration error, got %v", err)
	}
}

func TestVideoMissingFromUnsyncedCatalogueIsRetryable(t *testing.T) {
	const videoID = "01234567-1234-4234-8234-012345678901"
	const grantID = "01234567-1234-4234-8234-012345678902"
	token := strings.Repeat("s", 32)
	private, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	key, err := x509.MarshalPKIXPublicKey(&private.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	deadline := now.Add(time.Minute)
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		respond(w, http.StatusOK, map[string]any{"key": "channel-123-1", "videoId": videoID, "leaseUntil": deadline.UnixMilli()})
	}))
	defer api.Close()
	verifier, err := playback.New(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: key}), "api", "stream", api.URL+"/internal/playback/check", token, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	grant, err := jwt.NewWithClaims(jwt.SigningMethodRS256, playback.Claims{VideoID: videoID, Mode: "INTERNAL", Purpose: "probe", RegisteredClaims: jwt.RegisteredClaims{
		Issuer: "api", Audience: jwt.ClaimStrings{"stream"}, Subject: "media-worker", ID: grantID, IssuedAt: jwt.NewNumericDate(now), ExpiresAt: jwt.NewNumericDate(deadline),
	}}).SignedString(private)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name                string
		connected, complete bool
		status              int
	}{
		{"disconnected", false, true, http.StatusServiceUnavailable},
		{"first sync incomplete", true, false, http.StatusServiceUnavailable},
		{"absent after complete sync", true, true, http.StatusNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store, err := catalogue.Open(filepath.Join(t.TempDir(), "catalogue.json"))
			if err != nil {
				t.Fatal(err)
			}
			if err := store.Update(func(st *catalogue.State) error { st.InitialComplete = tc.complete; return nil }); err != nil {
				t.Fatal(err)
			}
			s := &service{store: store, token: token, authorization: verifier}
			if tc.connected {
				s.set(&runtime{})
			}
			req := httptest.NewRequest(http.MethodHead, "/internal/videos/"+videoID+"/stream", nil)
			req.Header.Set("Authorization", "Bearer "+token)
			req.Header.Set("X-Playback-Grant", grant)
			res := httptest.NewRecorder()
			s.ServeHTTP(res, req)
			if res.Code != tc.status {
				t.Fatalf("got %d, want %d: %s", res.Code, tc.status, res.Body.String())
			}
			if tc.status == http.StatusServiceUnavailable && res.Header().Get("Retry-After") == "" {
				t.Fatal("retryable failures should give the player a retry interval")
			}
		})
	}
}

func TestReconnectReasonRedactsUntypedErrors(t *testing.T) {
	const message = "saved session is not authorized; run interactive discovery login first"
	if got := reconnectReason(telegramConnectFailure(message)); got != message {
		t.Fatalf("got %q, want %q", got, message)
	}
	if got := reconnectReason(errors.New("private source details")); strings.Contains(got, "private") {
		t.Fatalf("reconnect reason exposed raw details: %q", got)
	}
	if got := reconnectReason(tgerr.New(406, "AUTH_KEY_DUPLICATED")); !strings.Contains(got, "separate VPS session") {
		t.Fatalf("duplicate session should have an actionable reason, got %q", got)
	}
	if got := reconnectReason(tgerr.New(400, "SENSITIVE_12345")); strings.Contains(got, "12345") {
		t.Fatalf("reconnect reason exposed raw Telegram details: %q", got)
	}
}
