package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"flag"
	"github.com/gotd/td/telegram"
	"github.com/gotd/td/telegram/updates"
	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	goruntime "runtime"
	"sort"
	"strconv"
	"streamweb/internal/catalogue"
	"streamweb/internal/config"
	"streamweb/internal/discovery"
	"streamweb/internal/observability"
	"streamweb/internal/playback"
	"streamweb/internal/streaming"
	login "streamweb/internal/telegram"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

type runtime struct {
	client *telegram.Client
	files  *streaming.FileConnections
	source discovery.Source
	ctx    context.Context
}
type service struct {
	mu              sync.RWMutex
	current         *runtime
	store           *catalogue.Store
	token           string
	activeMedia     atomic.Int64
	poll            time.Duration
	fileConnections int
	authorization   *playback.Verifier
	requests        atomic.Uint64
	errors          atomic.Uint64
	nextReadLog     atomic.Int64
}

func sourceFailureStatus(err error, duringRead, viewerGET bool) string {
	switch {
	case errors.Is(err, streaming.ErrNotFound), errors.Is(err, streaming.ErrUnsupported):
		return "PERMANENT_UNAVAILABLE"
	case duringRead, errors.Is(err, context.DeadlineExceeded), errors.Is(err, context.Canceled):
		return ""
	case !viewerGET && !errors.Is(err, streaming.ErrRateLimited):
		// A failed thumbnail, duration lookup or HEAD probe says little about
		// playback. Still honor explicit Telegram rate limits during setup.
		return ""
	default:
		return "TEMPORARY_UNAVAILABLE"
	}
}

// Only fixed, operator-facing messages use this type; raw Telegram errors stay redacted.
type telegramConnectFailure string

func (e telegramConnectFailure) Error() string { return string(e) }

func reconnectReason(err error) string {
	var known telegramConnectFailure
	if errors.As(err, &known) {
		return known.Error()
	}
	if rpc, ok := tgerr.As(err); ok {
		switch rpc.Type {
		case "AUTH_KEY_DUPLICATED":
			return "Telegram rejected a session used from multiple locations; sign in with a separate VPS session"
		case "AUTH_KEY_UNREGISTERED", "AUTH_KEY_INVALID", "SESSION_REVOKED", "SESSION_EXPIRED":
			return "Telegram no longer accepts the saved session; run interactive discovery login again"
		case "API_ID_INVALID", "API_ID_PUBLISHED_FLOOD":
			return "Telegram rejected the configured app credentials; check TELEGRAM_API_ID and TELEGRAM_API_HASH"
		case "CHANNEL_PRIVATE", "CHANNEL_INVALID", "CHAT_FORBIDDEN":
			return "Telegram denied access to the configured source; check account membership and TELEGRAM_SOURCE"
		case "FLOOD_WAIT", "FLOOD_PREMIUM_WAIT":
			return "Telegram asked the service to wait before retrying"
		}
		return "Telegram rejected a request"
	}
	var network *net.OpError
	if errors.As(err, &network) {
		return "Telegram network connection failed; check VPN, firewall, or VPS connectivity"
	}
	return streaming.SafeError(err)
}

func env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
func respond(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
func (s *service) get() *runtime  { s.mu.RLock(); defer s.mu.RUnlock(); return s.current }
func (s *service) set(r *runtime) { s.mu.Lock(); s.current = r; s.mu.Unlock() }
func (s *service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.requests.Add(1)
	if r.URL.Path == "/healthz" && r.Method == "GET" {
		respond(w, 200, map[string]bool{"alive": true})
		return
	}
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+s.token)) != 1 {
		respond(w, 401, map[string]string{"message": "Unauthorized"})
		return
	}
	if r.Method != "GET" && r.Method != "HEAD" {
		respond(w, 405, map[string]string{"message": "Method not allowed"})
		return
	}
	if r.URL.Path == "/internal/metrics" {
		var memory goruntime.MemStats
		goruntime.ReadMemStats(&memory)
		respond(w, 200, map[string]any{"container": observability.Snapshot(), "activeMediaRequests": s.activeMedia.Load(), "openDCPools": streaming.ActiveDCPools(), "goHeapBytes": memory.HeapAlloc, "goSystemBytes": memory.Sys, "goroutines": goruntime.NumGoroutine(), "requests": s.requests.Load(), "sourceErrors": s.errors.Load()})
		return
	}
	st := s.store.Snapshot()
	current := s.get()
	if r.URL.Path == "/readyz" {
		status := 200
		if current == nil || !st.InitialComplete || st.LastSuccess.IsZero() || time.Since(st.LastSuccess) > max(3*s.poll, 2*time.Minute) {
			status = 503
		}
		respond(w, status, map[string]any{"telegramConnected": current != nil, "sync": map[string]any{"initialComplete": st.InitialComplete, "lastSuccess": st.LastSuccess, "lastError": st.LastError, "revision": st.Revision}})
		return
	}
	if r.URL.Path == "/internal/catalogue" {
		items := make([]catalogue.Video, 0, len(st.Videos))
		for _, v := range st.Videos {
			items = append(items, v.Video)
		}
		sort.Slice(items, func(i, j int) bool { return items[i].UploadedAt > items[j].UploadedAt })
		respond(w, 200, map[string]any{"items": items, "sync": map[string]any{"initialComplete": st.InitialComplete, "lastSuccess": st.LastSuccess, "lastError": st.LastError, "revision": st.Revision}})
		return
	}
	const prefix = "/internal/videos/"
	if !strings.HasPrefix(r.URL.Path, prefix) || !strings.HasSuffix(r.URL.Path, "/stream") || r.URL.RawQuery != "" {
		http.NotFound(w, r)
		return
	}
	key := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, prefix), "/stream")
	ctx, finish, sourceKey, err := s.authorization.Open(r.Context(), w, r.Header.Get("X-Playback-Grant"), key)
	if err != nil {
		status := 401
		var denied playback.Denied
		if errors.As(err, &denied) {
			status = denied.Status
		}
		respond(w, status, map[string]string{"message": "Playback authorization is unavailable or denied"})
		return
	}
	defer finish()
	record, ok := st.Videos[sourceKey]
	if current == nil || (!ok && !st.InitialComplete) {
		w.Header().Set("Retry-After", "2")
		respond(w, http.StatusServiceUnavailable, map[string]string{"message": "Telegram catalogue is not ready; retry shortly"})
		return
	}
	if !ok {
		http.NotFound(w, r)
		return
	}
	// Informational only: admission is authorized per playback, never by a
	// process-wide viewer counter. Each request still bounds its own buffers.
	s.activeMedia.Add(1)
	defer s.activeMedia.Add(-1)
	ctx, cancel := context.WithTimeout(ctx, 3*time.Hour)
	defer cancel()
	stop := context.AfterFunc(current.ctx, cancel)
	defer stop()
	setup, done := context.WithTimeout(ctx, 20*time.Second)
	viewerGET := r.Method == http.MethodGet && !playback.IsProbe(ctx)
	reportError := func(err error, duringRead bool) {
		s.errors.Add(1)
		now := time.Now()
		next := s.nextReadLog.Load()
		if now.UnixNano() >= next && s.nextReadLog.CompareAndSwap(next, now.Add(10*time.Second).UnixNano()) {
			slog.Warn("stream_source_error", "video", key, "method", r.Method, "worker", playback.IsProbe(ctx), "duringRead", duringRead, "reason", streaming.SafeError(err))
		}
		status := sourceFailureStatus(err, duringRead, viewerGET)
		if status == "" {
			return
		}
		if status == "PERMANENT_UNAVAILABLE" {
			_ = s.store.Update(func(st *catalogue.State) error {
				if st.Videos[sourceKey] == record {
					delete(st.Videos, sourceKey)
				}
				return nil
			})
		}
		s.authorization.Source(key, status)
	}
	backend, err := streaming.NewTelegramBackendWithConnections(setup, current.client, current.source, record.MessageID, current.files, 20*time.Second)
	done()
	if err != nil {
		if ctx.Err() == nil {
			reportError(err, false)
		}
		respond(w, 502, map[string]string{"message": streaming.SafeError(err)})
		return
	}
	defer backend.Close()
	// No artificial video bitrate cap: backpressure and bounded parts control
	// buffering while the source and available network determine throughput.
	options := streaming.HTTPOptions{
		TrustedInternal: true, MessageID: record.MessageID, ChunkSize: 256 * 1024,
		SteadyChunkSize: streaming.TelegramWindow, Concurrency: 1,
		RequestTimeout: 3 * time.Hour, WriteTimeout: 15 * time.Second,
		OnSourceError: func(err error) { reportError(err, true) },
	}
	if viewerGET {
		options.ChunkSize = 128 * 1024
		options.ParallelReads = s.fileConnections > 1
		options.DurationSeconds = playback.DurationSeconds(ctx)
		if options.DurationSeconds == 0 && record.Video.Duration != nil {
			options.DurationSeconds = *record.Video.Duration
		}
		// Forego extra reads when the shared pool is busy. Playback itself
		// is never denied or terminated based on concurrent viewer counts.
		options.CanBoost = func() bool { return s.activeMedia.Load() <= int64(s.fileConnections/4) }
		if playback.NeedsSourceRecovery(ctx) {
			options.OnSourceReady = func() { s.authorization.Source(key, "AVAILABLE") }
		}
	}
	handler, err := streaming.NewHandler(backend.RequestProvider(), options)
	if err != nil {
		respond(w, 500, map[string]string{"message": "Stream initialization failed"})
		return
	}
	request := r.Clone(ctx)
	copiedURL := *r.URL
	request.URL = &copiedURL
	request.URL.Path = "/media/stream/" + strconv.Itoa(record.MessageID)
	slog.Info("stream_started", "video", key, "method", r.Method)
	handler.ServeHTTP(w, request)
}
func matches(message tg.MessageClass, source discovery.Source) bool {
	m, ok := message.(*tg.Message)
	if !ok {
		return false
	}
	switch peer := m.PeerID.(type) {
	case *tg.PeerChannel:
		return peer.ChannelID == source.Info.ID && source.Info.Kind != "group"
	case *tg.PeerChat:
		return peer.ChatID == source.Info.ID && source.Info.Kind == "group"
	}
	return false
}
func (s *service) connect(ctx context.Context, cfg config.Config, session, sourceName string) error {
	storage, err := login.NewStorage(session)
	if err != nil {
		return telegramConnectFailure("Telegram session storage is unavailable; check the configured path and permissions")
	}
	wake := make(chan struct{}, 1)
	notify := func() {
		select {
		case wake <- struct{}{}:
		default:
		}
	}
	dispatcher := tg.NewUpdateDispatcher()
	apply := func(message tg.MessageClass) error {
		current := s.get()
		if current != nil && matches(message, current.source) {
			// Live changes are persisted directly; scheduled sync and gap callbacks reconcile history.
			if err := s.store.Update(func(st *catalogue.State) error { catalogue.Upsert(st, message); return nil }); err != nil {
				return err
			}
		}
		return nil
	}
	dispatcher.OnNewChannelMessage(func(ctx context.Context, e tg.Entities, u *tg.UpdateNewChannelMessage) error { return apply(u.Message) })
	dispatcher.OnEditChannelMessage(func(ctx context.Context, e tg.Entities, u *tg.UpdateEditChannelMessage) error {
		return apply(u.Message)
	})
	dispatcher.OnNewMessage(func(ctx context.Context, e tg.Entities, u *tg.UpdateNewMessage) error { return apply(u.Message) })
	dispatcher.OnEditMessage(func(ctx context.Context, e tg.Entities, u *tg.UpdateEditMessage) error { return apply(u.Message) })
	dispatcher.OnDeleteChannelMessages(func(ctx context.Context, e tg.Entities, u *tg.UpdateDeleteChannelMessages) error {
		current := s.get()
		if current == nil || current.source.Info.Kind == "group" || current.source.Info.ID != u.ChannelID {
			return nil
		}
		return s.store.Update(func(st *catalogue.State) error {
			for _, id := range u.Messages {
				delete(st.Videos, catalogue.Key(st.Source, id))
			}
			return nil
		})
	})
	manager := updates.New(updates.Config{Handler: dispatcher, MaxChannelDifferenceConcurrency: 1, OnTooLong: notify, OnChannelTooLong: func(int64) { notify() }})
	client := telegram.NewClient(cfg.APIID, cfg.APIHash, telegram.Options{SessionStorage: storage, UpdateHandler: manager, OnTransfer: login.SerialTransfers()})
	return client.Run(ctx, func(clientCtx context.Context) error {
		setup, cancel := context.WithTimeout(clientCtx, 2*time.Minute)
		defer cancel()
		status, err := client.Auth().Status(setup)
		if err != nil {
			return telegramConnectFailure("Telegram session validation failed: " + reconnectReason(err))
		}
		if !status.Authorized {
			return telegramConnectFailure("saved session is not authorized; run interactive discovery login first")
		}
		if status.User == nil {
			return telegramConnectFailure("Telegram authentication did not return an account")
		}
		sources, err := discovery.Find(setup, client.API(), sourceName)
		if err != nil {
			return telegramConnectFailure("Telegram source lookup failed: " + reconnectReason(err))
		}
		if len(sources) != 1 {
			return telegramConnectFailure("source name must uniquely identify one accessible group/channel")
		}
		source := sources[0]
		if err = s.store.Update(func(st *catalogue.State) error {
			if st.Source.ID != 0 && (st.Source.ID != source.Info.ID || st.Source.Kind != source.Info.Kind) {
				return telegramConnectFailure("catalogue belongs to another source")
			}
			st.Source = source.Info
			return nil
		}); err != nil {
			return err
		}
		work, stop := context.WithCancel(clientCtx)
		defer stop()
		files, err := streaming.NewFileConnections(work, client, s.fileConnections)
		if err != nil {
			return err
		}
		defer files.Close()
		s.set(&runtime{client: client, files: files, source: source, ctx: work})
		defer s.set(nil)
		history := discovery.History(client.API(), source)
		fetchPage := func(ctx context.Context, offset, limit int) ([]tg.MessageClass, error) {
			leased, release, err := s.authorization.Discovery(ctx)
			if err != nil {
				return nil, err
			}
			defer release()
			return history(leased, offset, limit)
		}
		syncer := catalogue.Syncer{Store: s.store, Fetch: fetchPage, Source: source.Info, PageSize: 50}
		results := make(chan error, 2)
		go func() { results <- manager.Run(work, client.API(), status.User.ID, updates.AuthOptions{}) }()
		go func() {
			for {
				callCtx, end := context.WithTimeout(work, 30*time.Minute)
				err := syncer.Cycle(callCtx)
				end()
				delay := s.poll
				if err != nil {
					slog.Error("sync_failed", "reason", streaming.SafeError(err))
					if rpc, ok := tgerr.As(err); ok && (rpc.Type == "FLOOD_WAIT" || rpc.Type == "FLOOD_PREMIUM_WAIT") {
						delay = max(delay, time.Duration(rpc.Argument+1)*time.Second)
					}
				} else {
					slog.Info("sync_complete", "videos", len(s.store.Snapshot().Videos))
				}
				timer := time.NewTimer(delay)
				select {
				case <-work.Done():
					timer.Stop()
					results <- work.Err()
					return
				case <-wake:
					timer.Stop()
					if err != nil {
						select {
						case <-work.Done():
							results <- work.Err()
							return
						case <-time.After(delay):
						}
					}
				case <-timer.C:
				}
			}
		}()
		err = <-results
		stop()
		<-results
		return err
	})
}
func run() error {
	envPath := flag.String("env", ".env", "dotenv file")
	checkConfig := flag.Bool("check-config", false, "validate required configuration without contacting Telegram or starting HTTP")
	flag.Parse()
	cfg, err := config.LoadRuntime(*envPath)
	if err != nil {
		return err
	}
	token := os.Getenv("STREAM_SERVICE_TOKEN")
	if len(token) < 32 {
		return config.ValidationError("STREAM_SERVICE_TOKEN must be at least 32 characters")
	}
	poll, err := time.ParseDuration(env("SYNC_INTERVAL", "30s"))
	if err != nil || poll < 5*time.Second {
		return config.ValidationError("SYNC_INTERVAL must be at least 5s")
	}
	fileConnections, err := strconv.Atoi(env("TELEGRAM_FILE_CONNECTIONS", "32"))
	if err != nil || fileConnections < 1 || fileConnections > 256 {
		return config.ValidationError("TELEGRAM_FILE_CONNECTIONS must be between 1 and 256")
	}
	store, err := catalogue.Open(env("CATALOGUE_PATH", ".local/runtime/catalogue.json"))
	if err != nil {
		return err
	}
	publicKey := []byte(os.Getenv("PLAYBACK_PUBLIC_KEY_PEM"))
	if len(publicKey) == 0 {
		publicKey, err = os.ReadFile(env("PLAYBACK_PUBLIC_KEY_PATH", ".local/playback-public.pem"))
		if err != nil {
			return config.ValidationError("PLAYBACK_PUBLIC_KEY_PATH must identify a readable public key")
		}
	}
	checkInterval, err := time.ParseDuration(env("PLAYBACK_CHECK_INTERVAL", "15s"))
	if err != nil || checkInterval < time.Second || checkInterval > 15*time.Second {
		return config.ValidationError("invalid playback verification interval")
	}
	verifier, err := playback.New(publicKey, env("PLAYBACK_ISSUER", "habeshan-hub"), env("PLAYBACK_AUDIENCE", "habeshan-stream"), env("PLAYBACK_CHECK_URL", "http://127.0.0.1:3000/internal/playback/check"), token, checkInterval)
	if err != nil {
		return err
	}
	tolerance, err := time.ParseDuration(env("PLAYBACK_CLOCK_TOLERANCE", "30s"))
	if err != nil {
		return config.ValidationError("invalid clock tolerance")
	}
	if err = verifier.ConfigureKeys(os.Getenv("PLAYBACK_KEY_ID"), os.Getenv("PLAYBACK_PREVIOUS_KEYS_PATH"), tolerance); err != nil {
		return err
	}
	s := &service{store: store, token: token, poll: poll, fileConnections: fileConnections, authorization: verifier}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	address := env("STREAM_LISTEN", "127.0.0.1:8080")
	if _, _, err = net.SplitHostPort(address); err != nil {
		return config.ValidationError("invalid STREAM_LISTEN")
	}
	_, port, err := net.SplitHostPort(address)
	if err != nil {
		return config.ValidationError("invalid STREAM_LISTEN")
	}
	number, err := strconv.Atoi(port)
	if err != nil || number < 1 || number > 65535 {
		return config.ValidationError("STREAM_LISTEN must include a valid TCP port")
	}
	if *checkConfig {
		slog.Info("stream_configuration_valid")
		return nil
	}
	server := &http.Server{Addr: address, Handler: s, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 8192, BaseContext: func(net.Listener) context.Context { return ctx }}
	// Bind before starting Telegram work or reporting success. Windows can reserve
	// an otherwise unused port, so a failed bind needs a safe configuration error.
	listener, err := net.Listen("tcp", address)
	if err != nil {
		return config.ValidationError("STREAM_LISTEN cannot be opened; choose a free, non-reserved port (for local runtime commands, update .local/runtime.json)")
	}
	defer listener.Close()
	result := make(chan error, 1)
	go func() { result <- server.Serve(listener) }()
	workerDone := make(chan struct{})
	go func() {
		defer close(workerDone)
		delay := time.Second
		for ctx.Err() == nil {
			started := time.Now()
			err := s.connect(ctx, cfg, env("TELEGRAM_SESSION_PATH", ".sessions/telegram.session.json"), cfg.Source)
			if ctx.Err() != nil {
				return
			}
			var invalid config.ValidationError
			if errors.As(err, &invalid) {
				result <- err
				return
			}
			slog.Error("telegram_reconnecting", "reason", reconnectReason(err), "retrySeconds", delay.Seconds())
			select {
			case <-ctx.Done():
				return
			case <-time.After(delay):
			}
			if time.Since(started) > time.Minute {
				delay = time.Second
			} else {
				delay = min(delay*2, time.Minute)
			}
		}
	}()
	slog.Info("stream_service_started")
	select {
	case <-ctx.Done():
	case err = <-result:
		if !errors.Is(err, http.ErrServerClosed) {
			stop()
			return err
		}
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err = server.Shutdown(shutdown); err != nil {
		_ = server.Close()
	}
	select {
	case <-workerDone:
	case <-shutdown.Done():
	}
	return nil
}
func main() {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, nil)))
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		client := http.Client{Timeout: 3 * time.Second}
		address := env("STREAM_HEALTH_URL", "http://127.0.0.1:8080/healthz")
		u, err := url.Parse(address)
		if err != nil || u.Hostname() != "127.0.0.1" {
			os.Exit(1)
		}
		res, err := client.Get(address)
		if err != nil {
			os.Exit(1)
		}
		res.Body.Close()
		if res.StatusCode != 200 {
			os.Exit(1)
		}
		return
	}
	if err := run(); err != nil {
		var invalid config.ValidationError
		if errors.As(err, &invalid) {
			slog.Error("stream_configuration_error", "reason", invalid.Error())
		} else {
			slog.Error("stream_service_stopped", "reason", "configuration or runtime failure; verify required configuration and state permissions")
		}
		os.Exit(1)
	}
}
