package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"mime"
	"net"
	"net/http"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/Syntax-Syllogism/mk/internal/board"
	"github.com/Syntax-Syllogism/mk/internal/gitlog"
)

type server struct {
	store     *board.Store
	commits   *gitlog.Cache
	clientsMu sync.Mutex
	clients   map[chan string]bool
}

func runServe(args []string) error {
	fs := flag.NewFlagSet("mk", flag.ExitOnError)
	hostFlag := fs.String("host", "127.0.0.1", "IP address or hostname to listen on")
	portFlag := fs.Int("port", 0, "port to listen on (default: 8080 or next available)")
	dirFlag := fs.String("dir", "docs", "directory containing markdown tasks")
	versionFlag := fs.Bool("version", false, "print version information and exit")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *versionFlag {
		fmt.Printf("mk %s (commit %s, built %s)\n", version, commit, date)
		return nil
	}
	host := strings.TrimPrefix(strings.TrimSuffix(*hostFlag, "]"), "[")
	if ip := net.ParseIP(host); host == "" || host == "*" || (ip != nil && ip.IsUnspecified()) {
		return errors.New("-host requires a specific address or hostname")
	}
	store, err := board.Open(*dirFlag, board.Options{})
	if err != nil {
		return err
	}
	srv := &server{
		store:   store,
		commits: gitlog.NewCache(store.Dir(), log.Printf),
		clients: make(map[chan string]bool),
	}
	// Read commit dates now so that the first page load usually has them.
	srv.commits.Get(context.Background())
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	watchResult := make(chan error, 1)
	go func() { watchResult <- store.Watch(ctx, func() { srv.broadcast("update") }) }()
	startPort := *portFlag
	if startPort == 0 {
		startPort = 8080
	}
	listener, err := findListener(host, startPort)
	if err != nil {
		return fmt.Errorf("Could not find an available port: %w", err)
	}
	defer listener.Close()
	port := listener.Addr().(*net.TCPAddr).Port
	address := net.JoinHostPort(host, strconv.Itoa(port))
	fmt.Printf("MK // Kanban starting on http://%s\n", address)
	fmt.Printf("Watching directory: %s\n", *dirFlag)
	serveResult := make(chan error, 1)
	go func() { serveResult <- http.Serve(listener, srv.handler(host, port)) }()
	select {
	case err := <-watchResult:
		if err != nil {
			return fmt.Errorf("Watcher error: %w", err)
		}
		return fmt.Errorf("watcher stopped unexpectedly")
	case err := <-serveResult:
		return err
	}
}
func findListener(host string, startPort int) (net.Listener, error) {
	for port := startPort; port < startPort+100; port++ {
		l, err := net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(port)))
		if err == nil {
			return l, nil
		}
	}
	return nil, fmt.Errorf("no available ports in range %d-%d", startPort, startPort+99)
}

func (s *server) handler(host string, port int) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/board", s.handleBoard)
	mux.HandleFunc("/api/update", s.handleUpdate)
	mux.HandleFunc("/api/drop", s.handleDrop)
	mux.HandleFunc("/api/events", s.handleEvents)
	for name, contentType := range pageAssets {
		mux.HandleFunc("/"+name, servePageAsset(name, contentType))
	}
	mux.HandleFunc("/ui/", serveUI)
	mux.HandleFunc("/", serveIndex)

	portText := strconv.Itoa(port)
	hosts := map[string]bool{strings.ToLower(host): true}
	if host == "127.0.0.1" {
		hosts["localhost"] = true
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name, requestPort, err := net.SplitHostPort(r.Host)
		if err != nil && port == 80 {
			name, requestPort = strings.Trim(r.Host, "[]"), "80"
		}
		if requestPort != portText || !hosts[strings.ToLower(name)] {
			http.Error(w, "Unexpected Host", http.StatusForbidden)
			return
		}
		origins := r.Header.Values("Origin")
		if len(origins) > 1 || (len(origins) == 1 && !strings.EqualFold(origins[0], "http://"+r.Host)) {
			http.Error(w, "Unexpected Origin", http.StatusForbidden)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

// contentSecurityPolicy limits pages to this server's own assets. The hash
// allows the one inline script in index.html, which sets the theme before first
// paint; TestIndexSecurityHeaders fails when the two disagree.
const contentSecurityPolicy = "default-src 'self'; " +
	"script-src 'self' 'sha256-OiszCPcAhfARPmScETAPrAWUGbP73+dsRI7cbVhefic='; " +
	"style-src 'self'; img-src 'self' data:; frame-ancestors 'none'"

const maxUpdateBytes = 1 << 20

func readJSONPost(w http.ResponseWriter, r *http.Request, dest any) bool {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return false
	}
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" {
		http.Error(w, "Expected application/json", http.StatusUnsupportedMediaType)
		return false
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxUpdateBytes))
	err = decoder.Decode(dest)
	if err == nil {
		var extra json.RawMessage
		switch err = decoder.Decode(&extra); err {
		case io.EOF:
			return true
		case nil:
			err = errors.New("expected a single JSON object")
		}
	}
	var limitErr *http.MaxBytesError
	if errors.As(err, &limitErr) {
		http.Error(w, "Request body too large", http.StatusRequestEntityTooLarge)
	} else {
		http.Error(w, err.Error(), http.StatusBadRequest)
	}
	return false
}

func parseExpectedHash(value *string) (*[32]byte, error) {
	if value == nil {
		return nil, nil
	}
	hash, err := hex.DecodeString(*value)
	if err != nil || len(hash) != 32 {
		return nil, errors.New("expectedHash must be a hex SHA-256 hash")
	}
	expected := [32]byte(hash)
	return &expected, nil
}

func (s *server) handleUpdate(w http.ResponseWriter, r *http.Request) {
	var req struct {
		File         string   `json:"file"`
		Content      *string  `json:"content"`
		Status       string   `json:"status"`
		Order        *float64 `json:"order"`
		Tags         []string `json:"tags"`
		ExpectedHash *string  `json:"expectedHash"`
	}
	if !readJSONPost(w, r, &req) {
		return
	}
	expected, err := parseExpectedHash(req.ExpectedHash)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if !validHTTPTaskFile(w, req.File) {
		return
	}
	hashes, err := s.store.ApplyBatchWithHashes([]board.UpdateRequest{{
		File: req.File, Content: req.Content, Status: req.Status, Order: req.Order, Tags: req.Tags, ExpectedHash: expected,
	}})
	if err != nil {
		writeBoardError(w, err)
		return
	}
	w.Header().Set("ETag", fmt.Sprintf(`"%x"`, hashes[0]))
	w.WriteHeader(http.StatusOK)
}

func (s *server) handleDrop(w http.ResponseWriter, r *http.Request) {
	var req struct {
		File            string  `json:"file"`
		Status          string  `json:"status"`
		BeforeFile      string  `json:"beforeFile"`
		LastVisibleFile string  `json:"lastVisibleFile"`
		ExpectedHash    *string `json:"expectedHash"`
	}
	if !readJSONPost(w, r, &req) || !validHTTPTaskFile(w, req.File) {
		return
	}
	expected, err := parseExpectedHash(req.ExpectedHash)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if err := s.store.Move(req.File, req.Status, req.BeforeFile, req.LastVisibleFile, expected); err != nil {
		writeBoardError(w, err)
		return
	}
	w.WriteHeader(http.StatusOK)
}

func validHTTPTaskFile(w http.ResponseWriter, file string) bool {
	if file != "" && !strings.HasSuffix(file, ".md") {
		writeBoardError(w, board.ErrInvalidFile)
		return false
	}
	return true
}

func writeBoardError(w http.ResponseWriter, err error) {
	code := http.StatusInternalServerError
	switch {
	case errors.Is(err, board.ErrMissingFile), errors.Is(err, board.ErrInvalidFile), errors.Is(err, board.ErrConflictStatus), errors.Is(err, board.ErrOtherStatus), errors.Is(err, board.ErrNothingToUpdate), errors.Is(err, board.ErrInvalidDrop):
		code = http.StatusBadRequest
	case errors.Is(err, board.ErrEmptyClobber), errors.Is(err, board.ErrChanged), errors.Is(err, board.ErrConflictFile):
		code = http.StatusConflict
	}
	http.Error(w, err.Error(), code)
}

func (s *server) broadcast(msg string) {
	s.clientsMu.Lock()
	defer s.clientsMu.Unlock()
	for client := range s.clients {
		// A browser may disconnect between the context cancellation that
		// triggers handleEvents's cleanup and its removal from clients. Never
		// let that stale (or merely slow) connection block the watcher while
		// it holds clientsMu: doing so prevents every later file edit from
		// reaching healthy browsers too. Each SSE client has a one-message
		// buffer; if it is already waiting to refresh, dropping this duplicate
		// is safe because the eventual /api/board fetch reads the latest state.
		select {
		case client <- msg:
		default:
		}
	}
}

func (s *server) handleEvents(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")

	// Buffer one update so the filesystem watcher is never coupled to a
	// browser's network write. broadcast coalesces additional updates while
	// this client is already waiting to refresh.
	messageChan := make(chan string, 1)
	s.clientsMu.Lock()
	s.clients[messageChan] = true
	s.clientsMu.Unlock()

	defer func() {
		s.clientsMu.Lock()
		delete(s.clients, messageChan)
		s.clientsMu.Unlock()
	}()

	if f, ok := w.(http.Flusher); ok {
		f.Flush()
	}

	notify := r.Context().Done()
	for {
		select {
		case <-notify:
			return
		case msg := <-messageChan:
			fmt.Fprintf(w, "data: %s\n\n", msg)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
		}
	}
}

func (s *server) handleBoard(w http.ResponseWriter, r *http.Request) {
	snapshot := s.store.Snapshot()
	deps := board.AnalyzeDeps(snapshot.Tasks, snapshot.Archived)
	dates := s.commits.Get(r.Context())
	type webTask struct {
		board.Task
		Content      string            `json:"content"`
		Hash         string            `json:"hash"`
		Dependencies map[string]string `json:"dependencies,omitempty"`
		Cycle        bool              `json:"cycle,omitempty"`
		LastCommit   string            `json:"lastCommit,omitempty"`
		Section      string            `json:"section"`
	}
	tasks := make([]webTask, 0, len(snapshot.Tasks))
	for _, task := range board.SortForTable(snapshot.Tasks, snapshot.Columns) {
		entry := webTask{Task: task, Content: task.RawBody, Hash: hex.EncodeToString(task.Hash[:]), Cycle: deps.Cycles[task.File], Section: board.Section(task, snapshot.Columns)}
		if date, ok := dates[task.File]; ok {
			entry.LastCommit = date.UTC().Format(time.RFC3339)
		}
		if len(task.DependsOn) > 0 {
			entry.Dependencies = make(map[string]string, len(task.DependsOn))
			for _, slug := range task.DependsOn {
				switch {
				case deps.IsArchived(slug):
					entry.Dependencies[slug] = "archived"
				case deps.Missing(slug):
					entry.Dependencies[slug] = "missing"
				default:
					entry.Dependencies[slug] = "active"
				}
			}
		}
		tasks = append(tasks, entry)
	}
	data, err := json.Marshal(struct {
		Columns  []string        `json:"columns"`
		Tasks    []webTask       `json:"tasks"`
		DocsDir  string          `json:"docsDir"`
		Archived map[string]bool `json:"archived"`
	}{snapshot.Columns, tasks, snapshot.Dir, snapshot.Archived})
	if err != nil {
		http.Error(w, "Internal Server Error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	writeCacheable(w, r, data, true)
}

func serveIndex(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		http.NotFound(w, r)
		return
	}
	serveEmbedded(w, r, "index.html", "text/html; charset=utf-8")
}

const scriptType = "text/javascript; charset=utf-8"

// pageAssets are the embedded files index.html loads, apart from /ui/.
var pageAssets = map[string]string{
	"board.css":   "text/css; charset=utf-8",
	"search.js":   scriptType,
	"markdown.js": scriptType,
	"table.js":    scriptType,
	"board.js":    scriptType,
}

func servePageAsset(name, contentType string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		serveEmbedded(w, r, name, contentType)
	}
}

// uiTypes lists what /ui/ serves: the shared S&S stylesheet, its fonts and
// their licenses (vendored from docs-theme by scripts/sync-ui.sh).
var uiTypes = map[string]string{
	".css":   "text/css; charset=utf-8",
	".woff2": "font/woff2",
	".txt":   "text/plain; charset=utf-8",
}

func serveUI(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimPrefix(r.URL.Path, "/")
	contentType, ok := uiTypes[path.Ext(name)]
	if !ok || path.Clean(name) != name || !fs.ValidPath(name) {
		http.NotFound(w, r)
		return
	}
	if _, err := fs.Stat(indexHTML, name); err != nil {
		http.NotFound(w, r)
		return
	}
	serveEmbedded(w, r, name, contentType)
}

func serveEmbedded(w http.ResponseWriter, r *http.Request, name, contentType string) {
	data, err := indexHTML.ReadFile(name)
	if err != nil {
		http.Error(w, "Internal Server Error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if strings.HasPrefix(contentType, "text/html") {
		w.Header().Set("Content-Security-Policy", contentSecurityPolicy)
		w.Header().Set("X-Frame-Options", "DENY")
	}
	// WOFF2 is already compressed.
	writeCacheable(w, r, data, contentType != "font/woff2")
}

// writeCacheable sends data with an ETag, so a browser can keep a copy and get
// an empty 304 while it is unchanged. It revalidates on every use, so it never
// shows stale content. compress gzips the body for clients that accept it.
func writeCacheable(w http.ResponseWriter, r *http.Request, data []byte, compress bool) {
	sum := sha256.Sum256(data)
	// Weak, because the plain and gzipped bodies share it.
	etag := `W/"` + hex.EncodeToString(sum[:16]) + `"`
	h := w.Header()
	h.Set("Cache-Control", "private, no-cache")
	h.Set("ETag", etag)
	if compress {
		h.Set("Vary", "Accept-Encoding")
	}
	for _, candidate := range strings.Split(r.Header.Get("If-None-Match"), ",") {
		if strings.TrimSpace(candidate) == etag {
			w.WriteHeader(http.StatusNotModified)
			return
		}
	}
	if compress && acceptsGzip(r) {
		var buf bytes.Buffer
		gz := gzip.NewWriter(&buf)
		gz.Write(data) // Writes to a bytes.Buffer cannot fail.
		gz.Close()
		h.Set("Content-Encoding", "gzip")
		data = buf.Bytes()
	}
	h.Set("Content-Length", strconv.Itoa(len(data)))
	w.Write(data)
}

func acceptsGzip(r *http.Request) bool {
	for _, part := range strings.Split(r.Header.Get("Accept-Encoding"), ",") {
		name, params, _ := strings.Cut(part, ";")
		if strings.TrimSpace(name) == "gzip" {
			q, ok := strings.CutPrefix(strings.TrimSpace(params), "q=")
			weight, err := strconv.ParseFloat(q, 64)
			return !ok || err != nil || weight > 0
		}
	}
	return false
}
