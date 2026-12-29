package board

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestScanPublishesTasksDespiteArchiveError(t *testing.T) {
	for _, kind := range []string{"symlink", "non-directory"} {
		t.Run(kind, func(t *testing.T) {
			dir := t.TempDir()
			archive := filepath.Join(dir, "archive")
			if kind == "symlink" {
				if err := os.Symlink(t.TempDir(), archive); err != nil {
					t.Skipf("symlink unavailable: %v", err)
				}
			} else {
				writeTaskFile(t, dir, "archive", "not a directory")
			}
			writeTaskFile(t, dir, "card.md", "---\nstatus: TODO\n---\nbody")
			var warnings []string
			s, err := Open(dir, Options{Logf: func(format string, args ...any) {
				warnings = append(warnings, fmt.Sprintf(format, args...))
			}})
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(strings.Join(warnings, "\n"), "Archive scan error:") {
				t.Fatalf("Open did not report archive error: %v", warnings)
			}
			checkTasks := func(wantStatus string) {
				t.Helper()
				tasks := s.Snapshot().Tasks
				if len(tasks) != 1 || tasks[0].File != "card.md" || tasks[0].Status != wantStatus {
					t.Fatalf("snapshot tasks = %+v, want card.md with status %s", tasks, wantStatus)
				}
			}
			checkTasks("TODO")
			writeTaskFile(t, dir, "card.md", "---\nstatus: DONE\n---\nupdated")
			if err := s.Scan(); err == nil {
				t.Fatal("Scan did not report archive error")
			}
			checkTasks("DONE")
		})
	}
}

func TestTaskPathAcceptsFlatFilenames(t *testing.T) {
	path, err := (&Store{dir: "docs"}).TaskPath("notes..draft.md")
	if err != nil {
		t.Fatalf("taskPath returned error: %v", err)
	}

	want := filepath.Join("docs", "notes..draft.md")
	if path != want {
		t.Fatalf("taskPath() = %q, want %q", path, want)
	}
}

func TestTaskPathRejectsMissingFile(t *testing.T) {
	if _, err := (&Store{dir: "docs"}).TaskPath(""); err == nil {
		t.Fatal("taskPath accepted empty file")
	}
}

func TestTaskPathRejectsNestedAndTraversalPaths(t *testing.T) {
	tests := []string{
		"../main.go",
		"foo/../bar.md",
		"subdir/card.md",
		filepath.Join("subdir", "card.md"),
		filepath.Join("..", "main.go"),
	}

	for _, file := range tests {
		t.Run(file, func(t *testing.T) {
			if _, err := (&Store{dir: "docs"}).TaskPath(file); err == nil {
				t.Fatalf("taskPath accepted %q", file)
			}
		})
	}
}

func TestTaskPathRejectsAbsolutePaths(t *testing.T) {
	if _, err := (&Store{dir: "docs"}).TaskPath(filepath.Join(string(filepath.Separator), "tmp", "card.md")); err == nil {
		t.Fatal("taskPath accepted absolute path")
	}
}

func TestScanDocsIncludesMalformedFrontmatterTasks(t *testing.T) {
	dir := t.TempDir()
	store := &Store{dir: dir}
	writeTaskFile(t, dir, "bad.md", "---\nstatus: TODO\norder: soon\n---\nbody")
	writeTaskFile(t, dir, "good.md", "---\nstatus: TODO\n---\nbody")

	if err := store.Scan(); err != nil {
		t.Fatalf("scanDocs error: %v", err)
	}

	tasks := store.Snapshot().Tasks

	if len(tasks) != 2 {
		t.Fatalf("got %d tasks, want 2 (malformed frontmatter must not be dropped)", len(tasks))
	}
}

func TestSnapshotIsIndependent(t *testing.T) {
	s := testStore(t)
	writeTaskFile(t, s.Dir(), "card.md", "---\nstatus: TODO\norder: 1\ntags: [a]\ndepends_on: [b]\n---\nbody")
	if err := s.Scan(); err != nil {
		t.Fatal(err)
	}
	first := s.Snapshot()
	first.Columns[0] = "changed"
	first.Tasks[0].Tags[0] = "changed"
	first.Tasks[0].DependsOn[0] = "changed"
	*first.Tasks[0].Order = 9
	first.Tasks[0].Status = "changed"
	second := s.Snapshot()
	if second.Columns[0] != "TODO" || second.Tasks[0].Tags[0] != "a" || second.Tasks[0].DependsOn[0] != "b" || *second.Tasks[0].Order != 1 || second.Tasks[0].Status != "TODO" {
		t.Fatalf("mutation leaked: %+v", second)
	}
}
func TestStoreUsesInjectedLogger(t *testing.T) {
	dir := t.TempDir()
	writeTaskFile(t, dir, ConfigFileName, "columns: [TODO, CONFLICT]\n")
	writeTaskFile(t, dir, "bad.md", "---\norder: soon\n---\nbody")
	var messages []string
	s, err := Open(dir, Options{Logf: func(format string, args ...any) { messages = append(messages, fmt.Sprintf(format, args...)) }})
	if err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(messages, "\n")
	if !strings.Contains(joined, "reserved column") || !strings.Contains(joined, "Error parsing bad.md") {
		t.Fatalf("warnings=%s", joined)
	}
	if len(s.Snapshot().Tasks) != 1 {
		t.Fatal("malformed task was lost")
	}
}
func TestOpenCreatesDirectoryAndConfig(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "new")
	s, err := Open(dir, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if !filepath.IsAbs(s.Dir()) || s.Snapshot().Dir != s.Dir() {
		t.Fatal("dir is not absolute")
	}
	if _, err := os.Stat(filepath.Join(s.Dir(), ConfigFileName)); err != nil {
		t.Fatalf("missing config: %v", err)
	}
}

func TestSnapshotPreservesEmptyLists(t *testing.T) {
	s := testStore(t)
	writeTaskFile(t, s.Dir(), "card.md", "---\nstatus: TODO\ntags: []\ndepends_on: []\n---\nbody")
	if err := s.Scan(); err != nil {
		t.Fatal(err)
	}
	task := s.Snapshot().Tasks[0]
	if task.Tags == nil || task.DependsOn == nil {
		t.Fatal("empty lists became null in snapshot")
	}
}

func TestStoreConcurrentAccess(t *testing.T) {
	s := testStore(t)
	writeTaskFile(t, s.Dir(), "card.md", "---\nstatus: TODO\ntags: [x]\n---\nbody")
	if err := s.Scan(); err != nil {
		t.Fatal(err)
	}
	var workers sync.WaitGroup
	errors := make(chan error, 40)
	workers.Add(3)
	go func() {
		defer workers.Done()
		for i := 0; i < 20; i++ {
			if err := s.Apply(UpdateRequest{File: "card.md", Order: number(float64(i))}); err != nil {
				errors <- err
			}
		}
	}()
	go func() {
		defer workers.Done()
		for i := 0; i < 20; i++ {
			if err := s.Scan(); err != nil {
				errors <- err
			}
		}
	}()
	go func() {
		defer workers.Done()
		for i := 0; i < 20; i++ {
			snapshot := s.Snapshot()
			snapshot.Tasks[0].Tags[0] = "copy"
		}
	}()
	workers.Wait()
	close(errors)
	for err := range errors {
		t.Error(err)
	}
	task := s.Snapshot().Tasks[0]
	if task.Order == nil || *task.Order != 19 || task.Tags[0] != "x" {
		t.Fatalf("stale final snapshot: %+v", task)
	}
}

func TestParseErrorsAreLoggedOnChange(t *testing.T) {
	// With no config, Open also writes one from what it reads.
	for _, config := range []string{"columns: [TODO]\n", ""} {
		dir := t.TempDir()
		if config != "" {
			writeTaskFile(t, dir, ConfigFileName, config)
		}
		writeTaskFile(t, dir, "bad.md", "---\nstatus: TODO\norder: soon\n---\nbody")
		var logged []string
		s, err := Open(dir, Options{Logf: func(format string, args ...any) {
			if message := fmt.Sprintf(format, args...); strings.HasPrefix(message, "Error parsing ") {
				logged = append(logged, message)
			}
		}})
		if err != nil {
			t.Fatal(err)
		}
		rescan := func(want int) {
			t.Helper()
			for range 2 {
				if err := s.Scan(); err != nil {
					t.Fatal(err)
				}
			}
			if len(logged) != want {
				t.Fatalf("config %q: logged %d parse errors, want %d: %q", config, len(logged), want, logged)
			}
		}
		rescan(1)

		// A different error for the same file is news.
		writeTaskFile(t, dir, "bad.md", "---\nstatus: [\n---\nbody")
		rescan(2)

		// So is the same error once the file has recovered, or has been away.
		writeTaskFile(t, dir, "bad.md", "---\nstatus: TODO\n---\nbody")
		rescan(2)
		writeTaskFile(t, dir, "bad.md", "---\nstatus: [\n---\nbody")
		rescan(3)
		if err := os.Remove(filepath.Join(dir, "bad.md")); err != nil {
			t.Fatal(err)
		}
		rescan(3)
		writeTaskFile(t, dir, "bad.md", "---\nstatus: [\n---\nbody")
		rescan(4)
	}
}
