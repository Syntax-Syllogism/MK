package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Syntax-Syllogism/mk/internal/board"
	"github.com/Syntax-Syllogism/mk/internal/gitlog"
)

func TestBroadcastDoesNotBlockOnSlowSSEClient(t *testing.T) {
	slowClient := make(chan string, 1)
	srv := &server{clients: map[chan string]bool{slowClient: true}}

	// Fill the client's one-message queue to reproduce a browser that has
	// not yet consumed its previous SSE update. The watcher must be able to
	// continue scanning and broadcasting future file edits.
	slowClient <- "update"
	done := make(chan struct{})
	go func() {
		srv.broadcast("update")
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("broadcast blocked on a slow SSE client")
	}

	select {
	case got := <-slowClient:
		if got != "update" {
			t.Fatalf("queued message = %q, want update", got)
		}
	default:
		t.Fatal("broadcast unexpectedly removed the existing pending update")
	}
}

func writeTaskFile(t *testing.T, dir, name, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0644); err != nil {
		t.Fatalf("failed to write %s: %v", name, err)
	}
}

func TestParseErrorCardBodySurvivesUnrelatedSave(t *testing.T) {
	dir := t.TempDir()
	writeTaskFile(t, dir, "bad.md", "---\nstatus: TODO\norder: soon\n---\nImportant body I do not want to lose.")

	task, err := board.ParseTask(filepath.Join(dir, "bad.md"))
	if err != nil {
		t.Fatalf("parseTask error: %v", err)
	}

	// Simulates saveChanges(): posts back exactly what was loaded into the
	// editor, plus a tags change, without the user having edited the body.
	body := `{"file":"bad.md","content":` + jsonQuote(task.Content) + `,"tags":["x"]}`
	rec := doUpdate(t, dir, body)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}

	after, err := os.ReadFile(filepath.Join(dir, "bad.md"))
	if err != nil {
		t.Fatalf("read error: %v", err)
	}
	if !strings.Contains(string(after), "Important body I do not want to lose") {
		t.Fatalf("DATA LOSS: real body missing after round-trip save; file now:\n%s", after)
	}
}

func jsonQuote(s string) string {
	r := strings.NewReplacer("\\", "\\\\", "\"", "\\\"", "\n", "\\n")
	return "\"" + r.Replace(s) + "\""
}

func doUpdate(t *testing.T, docsDir string, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/update", bytes.NewBufferString(body))
	rec := httptest.NewRecorder()
	store, err := board.Open(docsDir, board.Options{Logf: func(string, ...any) {}})
	if err != nil {
		t.Fatal(err)
	}
	srv := &server{store: store}
	req.Header.Set("Content-Type", "application/json")
	srv.handleUpdate(rec, req)
	return rec
}

func TestUpdateTaskRejectsConflictStatus(t *testing.T) {
	dir := t.TempDir()
	writeTaskFile(t, dir, "card.md", "---\nstatus: TODO\n---\nbody")
	original, _ := os.ReadFile(filepath.Join(dir, "card.md"))

	rec := doUpdate(t, dir, `{"file":"card.md","status":"CONFLICT"}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusBadRequest)
	}

	after, _ := os.ReadFile(filepath.Join(dir, "card.md"))
	if !bytes.Equal(original, after) {
		t.Fatalf("file was modified: got %q, want %q", after, original)
	}
}

func TestUpdateTaskRejectsOtherStatus(t *testing.T) {
	dir := t.TempDir()
	writeTaskFile(t, dir, "card.md", "---\nstatus: TODO\n---\nbody")

	rec := doUpdate(t, dir, `{"file":"card.md","status":"OTHER"}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusBadRequest)
	}
}

func TestUpdateTaskWritesAndOverwritesOrder(t *testing.T) {
	dir := t.TempDir()
	writeTaskFile(t, dir, "card.md", "---\nstatus: TODO\n---\nbody")

	rec := doUpdate(t, dir, `{"file":"card.md","order":1.5}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	task, err := board.ParseTask(filepath.Join(dir, "card.md"))
	if err != nil {
		t.Fatalf("parseTask error: %v", err)
	}
	if task.Order == nil || *task.Order != 1.5 {
		t.Fatalf("Order = %v, want 1.5", task.Order)
	}

	rec = doUpdate(t, dir, `{"file":"card.md","order":2.25}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	task, err = board.ParseTask(filepath.Join(dir, "card.md"))
	if err != nil {
		t.Fatalf("parseTask error: %v", err)
	}
	if task.Order == nil || *task.Order != 2.25 {
		t.Fatalf("Order = %v, want 2.25 (overwrite, not duplicate)", task.Order)
	}

	content, _ := os.ReadFile(filepath.Join(dir, "card.md"))
	if strings.Count(string(content), "order:") != 1 {
		t.Fatalf("expected exactly one order: key, got content:\n%s", content)
	}
}

func TestUpdateTaskWritesOrderWithNoExistingFrontmatter(t *testing.T) {
	dir := t.TempDir()
	writeTaskFile(t, dir, "card.md", "just some body text, no frontmatter")

	rec := doUpdate(t, dir, `{"file":"card.md","order":3}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}

	task, err := board.ParseTask(filepath.Join(dir, "card.md"))
	if err != nil {
		t.Fatalf("parseTask error: %v", err)
	}
	if task.Order == nil || *task.Order != 3 {
		t.Fatalf("Order = %v, want 3", task.Order)
	}
}

// F16: a request with no status, order, content, or tags must be rejected
// before any file I/O, not fall through to writing an empty file.
func TestUpdateTaskRejectsEmptyRequest(t *testing.T) {
	dir := t.TempDir()
	writeTaskFile(t, dir, "b.md", "---\nstatus: TODO\n---\nPrecious body\n\nplease do not delete\n")
	original, _ := os.ReadFile(filepath.Join(dir, "b.md"))

	rec := doUpdate(t, dir, `{"file":"b.md"}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusBadRequest)
	}

	after, _ := os.ReadFile(filepath.Join(dir, "b.md"))
	if !bytes.Equal(original, after) {
		t.Fatalf("file was modified: got %q, want %q", after, original)
	}
}

// F17: adding tags to a frontmatter-less file must actually write them, not
// silently succeed while discarding the tags.
func TestUpdateTaskWritesTagsWithNoExistingFrontmatter(t *testing.T) {
	dir := t.TempDir()
	writeTaskFile(t, dir, "a.md", "just a body, no frontmatter")

	body := "urgent"
	rec := doUpdate(t, dir, `{"file":"a.md","content":"just a body, no frontmatter","tags":["`+body+`"]}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}

	task, err := board.ParseTask(filepath.Join(dir, "a.md"))
	if err != nil {
		t.Fatalf("parseTask error: %v", err)
	}
	if len(task.Tags) != 1 || task.Tags[0] != "urgent" {
		t.Fatalf("Tags = %v, want [urgent]", task.Tags)
	}
}

// F26: dragging a card (status + order, no content key — exactly what
// handleDrop sends) whose file has no frontmatter must preserve the file's
// existing body, not replace it with an empty one.
func TestUpdateTaskDragPreservesBodyWithNoExistingFrontmatter(t *testing.T) {
	dir := t.TempDir()
	body := "# Important Notes\n\nparagraph one\n\nparagraph two\n"
	writeTaskFile(t, dir, "a.md", body)

	rec := doUpdate(t, dir, `{"file":"a.md","status":"DONE","order":1}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", rec.Code, rec.Body.String())
	}

	task, err := board.ParseTask(filepath.Join(dir, "a.md"))
	if err != nil {
		t.Fatalf("parseTask error: %v", err)
	}
	if !strings.Contains(task.Content, "paragraph one") || !strings.Contains(task.Content, "paragraph two") {
		t.Fatalf("Content = %q, want the real body preserved", task.Content)
	}
}

// F26: a tag-only write to a frontmatter-less file must preserve the body too.
func TestUpdateTaskTagOnlyWritePreservesBodyWithNoExistingFrontmatter(t *testing.T) {
	dir := t.TempDir()
	body := "# Important Notes\n\nparagraph one\n\nparagraph two\n"
	writeTaskFile(t, dir, "a.md", body)

	rec := doUpdate(t, dir, `{"file":"a.md","tags":["urgent"]}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", rec.Code, rec.Body.String())
	}

	task, err := board.ParseTask(filepath.Join(dir, "a.md"))
	if err != nil {
		t.Fatalf("parseTask error: %v", err)
	}
	if !strings.Contains(task.Content, "paragraph one") || !strings.Contains(task.Content, "paragraph two") {
		t.Fatalf("Content = %q, want the real body preserved", task.Content)
	}
	if len(task.Tags) != 1 || task.Tags[0] != "urgent" {
		t.Fatalf("Tags = %v, want [urgent]", task.Tags)
	}
}

// F26: dragging a thematic-break-only note (F25's no-frontmatter case) must
// also preserve the body, not just be correctly diagnosed as frontmatter-less.
func TestUpdateTaskDragPreservesThematicBreakBody(t *testing.T) {
	dir := t.TempDir()
	body := "# My Notes\n\nintro\n\n---\n\nmiddle\n\n---\n\nend\n"
	writeTaskFile(t, dir, "notes.md", body)

	rec := doUpdate(t, dir, `{"file":"notes.md","status":"DONE","order":1}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", rec.Code, rec.Body.String())
	}

	task, err := board.ParseTask(filepath.Join(dir, "notes.md"))
	if err != nil {
		t.Fatalf("parseTask error: %v", err)
	}
	if !strings.Contains(task.Content, "intro") || !strings.Contains(task.Content, "middle") || !strings.Contains(task.Content, "end") {
		t.Fatalf("Content = %q, want the full body preserved", task.Content)
	}
}

// F18: an empty frontmatter block unmarshals to a nil map; updateTask must
// not panic assigning into it.
func TestUpdateTaskHandlesEmptyFrontmatterBlock(t *testing.T) {
	dir := t.TempDir()
	writeTaskFile(t, dir, "h.md", "---\n---\n\n# Title\n\nbody\n")

	rec := doUpdate(t, dir, `{"file":"h.md","status":"DONE","order":1}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}

	task, err := board.ParseTask(filepath.Join(dir, "h.md"))
	if err != nil {
		t.Fatalf("parseTask error: %v", err)
	}
	if task.Status != "DONE" {
		t.Fatalf("Status = %q, want DONE", task.Status)
	}
	if task.Order == nil || *task.Order != 1 {
		t.Fatalf("Order = %v, want 1", task.Order)
	}
}

// F24: deliberately clearing a frontmatter-less file's body (content: "")
// must be allowed — the empty-write guard should only block the case where
// nobody asked for an empty body at all.
func TestUpdateTaskAllowsDeliberateEmptyBody(t *testing.T) {
	dir := t.TempDir()
	writeTaskFile(t, dir, "a.md", "some body")

	rec := doUpdate(t, dir, `{"file":"a.md","content":""}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", rec.Code, rec.Body.String())
	}

	after, err := os.ReadFile(filepath.Join(dir, "a.md"))
	if err != nil {
		t.Fatalf("read error: %v", err)
	}
	if string(after) != "" {
		t.Fatalf("content = %q, want empty file", after)
	}
}

// F25: a file with no frontmatter but two "---" thematic breaks in its body
// must not be misparsed as having frontmatter.

func TestUpdateHTTPErrorMapping(t *testing.T) {
	for _, tc := range []struct {
		name, method, body, content, message string
		code                                 int
	}{
		{"method", http.MethodGet, `{}`, "body", "Method not allowed", 405},
		{"json", http.MethodPost, `{`, "body", "unexpected EOF", 400},
		{"missing", http.MethodPost, `{"status":"TODO"}`, "body", board.ErrMissingFile.Error(), 400},
		{"invalid", http.MethodPost, `{"file":"../card.md","status":"TODO"}`, "body", board.ErrInvalidFile.Error(), 400},
		{"conflict", http.MethodPost, `{"file":"card.md","status":"CONFLICT"}`, "body", board.ErrConflictStatus.Error(), 400},
		{"other", http.MethodPost, `{"file":"card.md","status":"OTHER"}`, "body", board.ErrOtherStatus.Error(), 400},
		{"nothing", http.MethodPost, `{"file":"card.md"}`, "body", board.ErrNothingToUpdate.Error(), 400},
		{"frontmatter", http.MethodPost, `{"file":"card.md","status":"DONE"}`, "---\nstatus: [\n---\nbody", board.ErrInvalidFrontmatter.Error(), 500},
		{"IO", http.MethodPost, `{"file":"missing.md","status":"DONE"}`, "body", "", 500},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			writeTaskFile(t, dir, "card.md", tc.content)
			store, err := board.Open(dir, board.Options{Logf: func(string, ...any) {}})
			if err != nil {
				t.Fatal(err)
			}
			srv := &server{store: store}
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(tc.method, "/api/update", strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
			srv.handleUpdate(rec, req)
			if rec.Code != tc.code {
				t.Fatalf("code=%d want %d: %s", rec.Code, tc.code, rec.Body.String())
			}
			if tc.message != "" && rec.Body.String() != tc.message+"\n" {
				t.Fatalf("message=%q want %q", rec.Body.String(), tc.message)
			}
		})
	}
}
func TestHTTPDoesNotExposeUnset(t *testing.T) {
	dir := t.TempDir()
	writeTaskFile(t, dir, "card.md", "---\nstatus: TODO\n---\nbody")
	rec := doUpdate(t, dir, `{"file":"card.md","unset":["status"]}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("unset-only code=%d", rec.Code)
	}
	rec = doUpdate(t, dir, `{"file":"card.md","tags":[],"unset":["status"]}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("tags code=%d", rec.Code)
	}
	task, err := board.ParseTask(filepath.Join(dir, "card.md"))
	if err != nil || task.Status != "TODO" || len(task.Tags) != 0 {
		t.Fatalf("HTTP unset applied: %+v %v", task, err)
	}
}
func TestBoardHTTPResponse(t *testing.T) {
	dir := t.TempDir()
	writeTaskFile(t, dir, "card.md", "---\nstatus: TODO\n---\nbody")
	store, err := board.Open(dir, board.Options{})
	if err != nil {
		t.Fatal(err)
	}
	srv := &server{store: store}
	rec := httptest.NewRecorder()
	srv.handleBoard(rec, httptest.NewRequest(http.MethodGet, "/api/board", nil))
	var response struct {
		Columns []string     `json:"columns"`
		Tasks   []board.Task `json:"tasks"`
		DocsDir string       `json:"docsDir"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if rec.Code != 200 || rec.Header().Get("Content-Type") != "application/json" || response.DocsDir != store.Dir() || len(response.Tasks) != 1 || len(response.Columns) != 1 || response.Columns[0] != "TODO" {
		t.Fatalf("response=%+v", response)
	}
}

func TestBoardHTTPSection(t *testing.T) {
	dir := t.TempDir()
	want := map[string]string{
		"configured.md": "DOING",
		"conflict.md":   "CONFLICT",
		"broken.md":     "OTHER",
		"unknown.md":    "OTHER",
		"missing.md":    "OTHER",
	}
	writeTaskFile(t, dir, board.ConfigFileName, "columns:\n  - TODO\n  - DOING\n")
	writeTaskFile(t, dir, "configured.md", "---\nstatus: DOING\n---\nbody")
	writeTaskFile(t, dir, "conflict.md", "<<<<<<< HEAD\nstatus: DOING\n=======\nstatus: TODO\n>>>>>>> other\n")
	writeTaskFile(t, dir, "broken.md", "---\nstatus: DOING\ntags: [\n---\nbody")
	writeTaskFile(t, dir, "unknown.md", "---\nstatus: SOMEDAY\n---\nbody")
	writeTaskFile(t, dir, "missing.md", "---\nproject: mk\n---\nbody")
	store, err := board.Open(dir, board.Options{})
	if err != nil {
		t.Fatal(err)
	}
	srv := &server{store: store}
	rec := httptest.NewRecorder()
	srv.handleBoard(rec, httptest.NewRequest(http.MethodGet, "/api/board", nil))
	var response struct {
		Tasks []struct {
			File    string `json:"file"`
			Section string `json:"section"`
		} `json:"tasks"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, task := range response.Tasks {
		got[task.File] = task.Section
	}
	if !maps.Equal(got, want) {
		t.Fatalf("sections = %v, want %v", got, want)
	}
}

func TestBoardHTTPLastCommit(t *testing.T) {
	for _, inRepo := range []bool{false, true} {
		name := "outside Git"
		if inRepo {
			name = "committed and untracked"
		}
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			writeTaskFile(t, dir, "card.md", "---\nstatus: TODO\n---\nbody")
			const date = "2026-01-01T05:30:00+05:30"
			if inRepo {
				if _, err := exec.LookPath("git"); err != nil {
					t.Skip("Git unavailable:", err)
				}
				git := func(args ...string) {
					t.Helper()
					cmd := exec.Command("git", args...)
					cmd.Dir = dir
					cmd.Env = append(os.Environ(), "GIT_COMMITTER_DATE="+date)
					if out, err := cmd.CombinedOutput(); err != nil {
						t.Fatalf("git %v: %v\n%s", args, err, out)
					}
				}
				git("init")
				git("add", "card.md")
				git("-c", "user.name=MK test", "-c", "user.email=mk@example.test", "-c", "commit.gpgSign=false", "commit", "-m", "Add card")
				writeTaskFile(t, dir, "untracked.md", "---\nstatus: TODO\n---\nbody")
			}
			store, err := board.Open(dir, board.Options{})
			if err != nil {
				t.Fatal(err)
			}
			// The log function is silent because a refresh can outlive the test.
			srv := &server{store: store, commits: gitlog.NewCache(store.Dir(), func(string, ...any) {})}
			wantCount := 1
			if inRepo {
				wantCount = 2
			}
			type boardResponse struct {
				Tasks []map[string]any `json:"tasks"`
			}
			get := func() boardResponse {
				t.Helper()
				rec := httptest.NewRecorder()
				srv.handleBoard(rec, httptest.NewRequest(http.MethodGet, "/api/board", nil))
				var response boardResponse
				if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
					t.Fatal(err)
				}
				if rec.Code != http.StatusOK || len(response.Tasks) != wantCount {
					t.Fatalf("HTTP %d: %s", rec.Code, rec.Body)
				}
				return response
			}
			dated := func(response boardResponse) bool {
				for _, task := range response.Tasks {
					if _, present := task["lastCommit"]; present {
						return true
					}
				}
				return false
			}
			// Dates arrive on a later fetch. Outside Git they never do, so only
			// poll long enough for several refreshes to finish.
			wait := 500 * time.Millisecond
			if inRepo {
				wait = 10 * time.Second
			}
			response := get()
			for deadline := time.Now().Add(wait); !dated(response) && time.Now().Before(deadline); response = get() {
				time.Sleep(20 * time.Millisecond)
			}
			if inRepo && !dated(response) {
				t.Fatal("lastCommit never appeared")
			}
			for _, task := range response.Tasks {
				date, present := task["lastCommit"]
				if inRepo && task["file"] == "card.md" {
					if date != "2026-01-01T00:00:00Z" {
						t.Errorf("lastCommit = %v, want committer date in UTC RFC 3339", date)
					}
				} else if present {
					t.Errorf("%s has unexpected lastCommit = %v", task["file"], date)
				}
			}
		})
	}
}

// sseRecorder signals flushes without opening a network socket.
type sseRecorder struct {
	*httptest.ResponseRecorder
	flushed chan struct{}
}

func (r *sseRecorder) Flush() { r.ResponseRecorder.Flush(); r.flushed <- struct{}{} }
func TestSSEDeliveryAndCleanup(t *testing.T) {
	srv := &server{clients: map[chan string]bool{}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req := httptest.NewRequest(http.MethodGet, "/api/events", nil).WithContext(ctx)
	rec := &sseRecorder{ResponseRecorder: httptest.NewRecorder(), flushed: make(chan struct{}, 1)}
	done := make(chan struct{})
	go func() { srv.handleEvents(rec, req); close(done) }()
	select {
	case <-rec.flushed:
	case <-time.After(time.Second):
		t.Fatal("SSE headers were not flushed on connect")
	}
	srv.broadcast("update")
	select {
	case <-rec.flushed:
	case <-time.After(time.Second):
		t.Fatal("SSE did not flush")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("SSE did not stop")
	}
	if rec.Body.String() != "data: update\n\n" || rec.Header().Get("Content-Type") != "text/event-stream" {
		t.Fatalf("SSE response=%s", rec.Body.String())
	}
	srv.clientsMu.Lock()
	n := len(srv.clients)
	srv.clientsMu.Unlock()
	if n != 0 {
		t.Fatal("SSE client did not unregister")
	}
}

func TestWebRequestGuards(t *testing.T) {
	dir := t.TempDir()
	writeTaskFile(t, dir, "card.md", "body")
	store, err := board.Open(dir, board.Options{})
	if err != nil {
		t.Fatal(err)
	}
	handler := (&server{store: store}).handler("127.0.0.1", 8080)
	const request = `{"file":"card.md","status":"DONE"}`
	for _, tc := range []struct {
		name, path, host, origin, contentType, data string
		code                                        int
	}{
		{"board Host", "/api/board", "other.test:8080", "", "", "", 403},
		{"event Host", "/api/events", "127.0.0.1:8081", "", "", "", 403},
		{"cross origin", "/api/update", "127.0.0.1:8080", "http://localhost:8080", "application/json", request, 403},
		{"opaque origin", "/api/update", "127.0.0.1:8080", "null", "application/json", request, 403},
		{"plain text", "/api/update", "127.0.0.1:8080", "", "text/plain", request, 415},
		{"missing content type", "/api/update", "127.0.0.1:8080", "", "", request, 415},
		{"oversize", "/api/update", "127.0.0.1:8080", "", "application/json", `{"content":"` + strings.Repeat("x", maxUpdateBytes) + `"}`, 413},
		{"trailing oversize", "/api/update", "127.0.0.1:8080", "", "application/json", request + strings.Repeat(" ", maxUpdateBytes), 413},
		{"trailing value", "/api/update", "127.0.0.1:8080", "", "application/json", request + "{}", 400},
		{"approved host and origin", "/api/update", "localhost:8080", "http://localhost:8080", "application/json; charset=utf-8", request, 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "http://"+tc.host+tc.path, strings.NewReader(tc.data))
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			req.Header.Set("Content-Type", tc.contentType)
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != tc.code {
				t.Fatalf("got %d, want %d: %s", rec.Code, tc.code, rec.Body.String())
			}
			if tc.code != http.StatusOK {
				data, err := os.ReadFile(filepath.Join(dir, "card.md"))
				if err != nil || string(data) != "body" {
					t.Fatalf("rejected request changed file: %q, %v", data, err)
				}
			}
		})
	}
}

func TestWebUpdatesRejectStaleHashAndConflictBody(t *testing.T) {
	dir := t.TempDir()
	writeTaskFile(t, dir, "card.md", "---\nstatus: TODO\n---\n\nbody\n")
	store, err := board.Open(dir, board.Options{})
	if err != nil {
		t.Fatal(err)
	}
	srv := &server{store: store}
	rec := httptest.NewRecorder()
	srv.handleBoard(rec, httptest.NewRequest(http.MethodGet, "/api/board", nil))
	var response struct {
		Tasks []struct{ Hash, Content string }
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil || len(response.Tasks) != 1 {
		t.Fatalf("board response: %s, %v", rec.Body.String(), err)
	}
	task := response.Tasks[0]
	if task.Content != "\nbody\n" || len(task.Hash) != 64 {
		t.Fatalf("board task = %+v", task)
	}
	change := `{"file":"card.md","tags":["edited"],"expectedHash":"` + task.Hash + `"}`
	saved := doUpdate(t, dir, change)
	if saved.Code != http.StatusOK || len(saved.Header().Get("ETag")) != 66 {
		t.Fatalf("save: %d %v %s", saved.Code, saved.Header(), saved.Body.String())
	}
	if rec := doUpdate(t, dir, change); rec.Code != http.StatusConflict {
		t.Fatalf("stale update: %d %s", rec.Code, rec.Body.String())
	}
	conflict := "---\nstatus: TODO\n---\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> branch\n"
	writeTaskFile(t, dir, "card.md", conflict)
	if rec := doUpdate(t, dir, `{"file":"card.md","tags":[]}`); rec.Code != http.StatusConflict {
		t.Fatalf("conflict body: %d %s", rec.Code, rec.Body.String())
	}
	data, err := os.ReadFile(filepath.Join(dir, "card.md"))
	if err != nil || string(data) != conflict {
		t.Fatalf("conflict file was modified: %q, %v", data, err)
	}
}

func TestWebDropOrdersUnorderedTailAndReportsArchivedDependencies(t *testing.T) {
	dir := t.TempDir()
	writeTaskFile(t, dir, board.ConfigFileName, "columns: [TODO, DONE]\n")
	writeTaskFile(t, dir, "first.md", "---\nstatus: DONE\norder: 10\n---\nfirst")
	writeTaskFile(t, dir, "tail.md", "---\nstatus: DONE\n---\ntail")
	writeTaskFile(t, dir, "moving.md", "---\nstatus: TODO\ndepends_on: [old, missing, first]\n---\n")
	archive := filepath.Join(dir, "archive")
	if err := os.Mkdir(archive, 0755); err != nil {
		t.Fatal(err)
	}
	writeTaskFile(t, archive, "old.md", "archived")
	store, err := board.Open(dir, board.Options{})
	if err != nil {
		t.Fatal(err)
	}
	srv := &server{store: store}
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/drop", strings.NewReader(`{"file":"moving.md","status":"DONE","lastVisibleFile":"tail.md"}`))
	req.Header.Set("Content-Type", "application/json")
	srv.handleDrop(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("drop: %d %s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	srv.handleBoard(rec, httptest.NewRequest(http.MethodGet, "/api/board", nil))
	var response struct {
		Tasks []struct {
			File         string
			Order        float64
			Dependencies map[string]string
		}
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	tasks := response.Tasks
	if len(tasks) != 3 || tasks[1].File != "tail.md" || tasks[1].Order != 11 || tasks[2].File != "moving.md" || tasks[2].Order != 12 {
		t.Fatalf("wrong drop order: %+v", tasks)
	}
	deps := tasks[2].Dependencies
	if deps["old"] != "archived" || deps["missing"] != "missing" || deps["first"] != "active" {
		t.Fatalf("dependencies = %v", deps)
	}
}

func TestBoardHTTPDoesNotWaitForGit(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the stand-in for git is a shell script")
	}
	bin := t.TempDir()
	// Stands in for a slow git: it runs until the test creates the release file.
	script := "#!/bin/sh\nwhile [ ! -f \"$MK_TEST_GIT/release\" ]; do sleep 0.05; done\n: > \"$MK_TEST_GIT/finished\"\nexit 1\n"
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("MK_TEST_GIT", bin)
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	dir := t.TempDir()
	writeTaskFile(t, dir, "card.md", "---\nstatus: TODO\n---\nbody")
	store, err := board.Open(dir, board.Options{})
	if err != nil {
		t.Fatal(err)
	}
	srv := &server{store: store, commits: gitlog.NewCache(store.Dir(), func(string, ...any) {})}
	start := time.Now()
	for i := 0; i < 2; i++ {
		rec := httptest.NewRecorder()
		srv.handleBoard(rec, httptest.NewRequest(http.MethodGet, "/api/board", nil))
		if rec.Code != http.StatusOK || bytes.Contains(rec.Body.Bytes(), []byte("lastCommit")) {
			t.Fatalf("HTTP %d: %s", rec.Code, rec.Body)
		}
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Errorf("/api/board took %v while git was running", elapsed)
	}
	if err := os.WriteFile(filepath.Join(bin, "release"), nil, 0644); err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		if _, err := os.Stat(filepath.Join(bin, "finished")); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the background refresh never ran git")
		}
	}
}

func TestWebServesSharedUI(t *testing.T) {
	handler := (&server{}).handler("127.0.0.1", 8080)
	for _, tc := range []struct {
		path, contentType string
		code              int
	}{
		{"/ui/ui.css", "text/css; charset=utf-8", 200},
		{"/ui/ui-fonts.css", "text/css; charset=utf-8", 200},
		{"/ui/fonts/jetbrains-mono-latin-wght-normal.woff2", "font/woff2", 200},
		{"/ui/fonts/OFL-jetbrains-mono.txt", "text/plain; charset=utf-8", 200},
		{"/ui/missing.css", "", 404},
		{"/ui/", "", 404},
		// ServeMux redirects dot segments to the clean path before serveUI runs.
		{"/ui/../board.js", "", 307},
		{"/ui/fonts/../ui.css", "", 307},
	} {
		t.Run(tc.path, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080"+tc.path, nil)
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != tc.code {
				t.Fatalf("got %d, want %d", rec.Code, tc.code)
			}
			if tc.code != http.StatusOK {
				return
			}
			if got := rec.Header().Get("Content-Type"); got != tc.contentType {
				t.Fatalf("Content-Type %q, want %q", got, tc.contentType)
			}
			if rec.Header().Get("X-Content-Type-Options") != "nosniff" {
				t.Fatal("missing nosniff")
			}
			if rec.Body.Len() == 0 {
				t.Fatal("empty body")
			}
		})
	}
}

func TestWebServesPageAssets(t *testing.T) {
	handler := (&server{}).handler("127.0.0.1", 8080)
	page, err := indexHTML.ReadFile("index.html")
	if err != nil {
		t.Fatal(err)
	}
	var loaded []string
	for _, match := range regexp.MustCompile(`(?:src|href)="/([^"/]+)"`).FindAllStringSubmatch(string(page), -1) {
		loaded = append(loaded, match[1])
	}
	// Scripts share one global scope, so board.js must follow what it uses.
	want := []string{"board.css", "search.js", "markdown.js", "table.js", "board.js"}
	if !slices.Equal(loaded, want) {
		t.Fatalf("index.html loads %q, want %q", loaded, want)
	}
	for _, name := range want {
		t.Run(name, func(t *testing.T) {
			serve := func(method, etag string) *httptest.ResponseRecorder {
				req := httptest.NewRequest(method, "http://127.0.0.1:8080/"+name, nil)
				req.Header.Set("If-None-Match", etag)
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, req)
				return rec
			}
			rec := serve(http.MethodGet, "")
			contentType := "text/javascript; charset=utf-8"
			if strings.HasSuffix(name, ".css") {
				contentType = "text/css; charset=utf-8"
			}
			if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != contentType || rec.Body.Len() == 0 {
				t.Fatalf("GET: %d %v, %d bytes", rec.Code, rec.Header(), rec.Body.Len())
			}
			if rec.Header().Get("X-Content-Type-Options") != "nosniff" || rec.Header().Get("Cache-Control") != "private, no-cache" {
				t.Fatalf("headers: %v", rec.Header())
			}
			if cached := serve(http.MethodGet, rec.Header().Get("ETag")); cached.Code != http.StatusNotModified {
				t.Fatalf("revalidation: %d", cached.Code)
			}
			if post := serve(http.MethodPost, ""); post.Code != http.StatusMethodNotAllowed || post.Header().Get("Allow") != "GET, HEAD" {
				t.Fatalf("POST: %d %v", post.Code, post.Header())
			}
		})
	}
}

func TestIndexLoadsNoRemoteAssets(t *testing.T) {
	data, err := indexHTML.ReadFile("index.html")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "fonts.googleapis.com") || strings.Contains(string(data), "https://fonts.") {
		t.Fatal("index.html loads remote fonts")
	}
}

func TestIndexSecurityHeaders(t *testing.T) {
	handler := (&server{}).handler("127.0.0.1", 8080)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("got %d", rec.Code)
	}
	if got := rec.Header().Get("X-Frame-Options"); got != "DENY" {
		t.Errorf("X-Frame-Options = %q, want DENY", got)
	}
	if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Errorf("X-Content-Type-Options = %q, want nosniff", got)
	}
	// Browsers normalise line endings before hashing an inline script.
	page := strings.ReplaceAll(rec.Body.String(), "\r\n", "\n")
	if strings.Count(page, "<script>") != 1 {
		t.Fatal("index.html must have exactly one inline script for the CSP hash to cover")
	}
	_, script, _ := strings.Cut(page, "<script>")
	script, _, _ = strings.Cut(script, "</script>")
	sum := sha256.Sum256([]byte(script))
	want := []string{
		"default-src 'self'",
		"script-src 'self' 'sha256-" + base64.StdEncoding.EncodeToString(sum[:]) + "'",
		"style-src 'self'",
		"img-src 'self' data:",
		"frame-ancestors 'none'",
	}
	if got := rec.Header().Get("Content-Security-Policy"); got != strings.Join(want, "; ") {
		t.Errorf("Content-Security-Policy = %q, want %q", got, strings.Join(want, "; "))
	}
	// The policy would block an inline handler attribute without an error here.
	if handlers := regexp.MustCompile(`<[^>]*\son[a-z]+=`).FindAllString(page, -1); handlers != nil {
		t.Errorf("index.html has inline event handlers: %q", handlers)
	}
	// Likewise inline styles.
	if styles := regexp.MustCompile(`<style|<[^>]*\sstyle=`).FindAllString(page, -1); styles != nil {
		t.Errorf("index.html has inline styles: %q", styles)
	}
	// The scripts write markup too, and the policy covers what they write.
	for name := range pageAssets {
		data, err := indexHTML.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		if regexp.MustCompile(`<style|\sstyle=|setAttribute\(\s*["']style`).Match(data) {
			t.Errorf("%s writes inline styles", name)
		}
	}
}

func TestCacheableResponses(t *testing.T) {
	body := []byte(strings.Repeat("full text ", 200))
	serve := func(header, value string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		if header != "" {
			req.Header.Set(header, value)
		}
		rec := httptest.NewRecorder()
		writeCacheable(rec, req, body, true)
		return rec
	}

	plain := serve("", "")
	if plain.Header().Get("Content-Encoding") != "" || plain.Body.String() != string(body) {
		t.Fatal("a client without gzip support must get the plain body")
	}
	if refused := serve("Accept-Encoding", "gzip;q=0"); refused.Header().Get("Content-Encoding") != "" {
		t.Fatal("gzip;q=0 must get the plain body")
	}

	zipped := serve("Accept-Encoding", "br, gzip")
	reader, err := gzip.NewReader(zipped.Body)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := io.ReadAll(reader)
	if err != nil || string(decoded) != string(body) {
		t.Fatalf("gzipped body does not round-trip: %v", err)
	}

	cached := serve("If-None-Match", plain.Header().Get("ETag"))
	if cached.Code != http.StatusNotModified || cached.Body.Len() != 0 {
		t.Fatalf("matching ETag: status %d, %d bytes", cached.Code, cached.Body.Len())
	}
	if other := serve("If-None-Match", `W/"other"`); other.Code != http.StatusOK {
		t.Fatalf("different ETag: status %d", other.Code)
	}
}
