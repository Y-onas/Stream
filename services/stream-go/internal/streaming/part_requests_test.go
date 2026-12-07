package streaming

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gotd/td/tg"
)

func testPartRequest(offset int64, reference string) *tg.UploadGetFileRequest {
	return &tg.UploadGetFileRequest{
		Location: &tg.InputDocumentFileLocation{ID: 71, AccessHash: 82, FileReference: []byte(reference)},
		Offset:   offset,
		Limit:    256 * 1024,
	}
}

func TestPartRequestsShareOnlyActiveReads(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		parts := partRequests{lifetime: t.Context()}
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		release := make(chan struct{})
		result := &tg.UploadFile{Bytes: []byte{1, 2, 3}}
		var fetches int
		fetch := func(ctx context.Context, _ int, _ *tg.UploadGetFileRequest) (tg.UploadFileClass, error) {
			fetches++
			select {
			case <-release:
				return result, nil
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}

		first := make(chan error, 1)
		go func() {
			_, err := parts.get(ctx, 2, testPartRequest(0, "ref"), time.Second, fetch)
			first <- err
		}()
		synctest.Wait()
		second := make(chan tg.UploadFileClass, 1)
		go func() {
			file, _ := parts.get(t.Context(), 2, testPartRequest(0, "ref"), time.Second, fetch)
			second <- file
		}()
		synctest.Wait()
		if fetches != 1 {
			t.Errorf("identical reads started %d Telegram requests", fetches)
		}
		cancel()
		if err := <-first; !errors.Is(err, context.Canceled) {
			t.Errorf("first viewer did not cancel: %v", err)
		}
		close(release)
		if actual := <-second; actual != result {
			t.Fatal("the remaining viewer lost the active read")
		}
		if _, err := parts.get(t.Context(), 2, testPartRequest(0, "ref"), time.Second, fetch); err != nil || fetches != 2 {
			t.Fatalf("a completed read was reused: calls=%d err=%v", fetches, err)
		}
	})
}

func TestPartRequestsSeparateRangesAndReferences(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		parts := partRequests{lifetime: t.Context()}
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		started := make(chan struct{}, 3)
		stopped := make(chan struct{}, 3)
		fetch := func(ctx context.Context, _ int, _ *tg.UploadGetFileRequest) (tg.UploadFileClass, error) {
			started <- struct{}{}
			<-ctx.Done()
			stopped <- struct{}{}
			return nil, ctx.Err()
		}
		for _, req := range []*tg.UploadGetFileRequest{
			testPartRequest(0, "ref"), testPartRequest(256*1024, "ref"), testPartRequest(0, "refreshed"),
		} {
			go func() { _, _ = parts.get(ctx, 2, req, time.Second, fetch) }()
		}
		synctest.Wait()
		if len(started) != 3 {
			t.Errorf("different offsets or references were combined: calls=%d", len(started))
		}
		cancel()
		synctest.Wait()
		if len(stopped) != 3 || len(parts.pending) != 0 {
			t.Fatalf("orphaned Telegram reads were left running: stopped=%d pending=%d", len(stopped), len(parts.pending))
		}
	})
}
