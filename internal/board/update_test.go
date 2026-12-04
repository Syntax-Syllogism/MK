package board

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func testStore(t *testing.T) *Store {
	t.Helper()
	s, err := Open(t.TempDir(), Options{Logf: func(string, ...any) {}})
	if err != nil {
		t.Fatal(err)
	}
	return s
}
func number(v float64) *float64 { return &v }
func TestApplyErrors(t *testing.T) {
	cases := []struct {
		name string
		req  UpdateRequest
		want error
	}{
		{"missing file", UpdateRequest{Status: "TODO"}, ErrMissingFile},
		{"invalid file", UpdateRequest{File: "../card.md", Status: "TODO"}, ErrInvalidFile},
		{"conflict", UpdateRequest{File: "card.md", Status: StatusConflict}, ErrConflictStatus},
		{"other", UpdateRequest{File: "card.md", Status: StatusOther}, ErrOtherStatus},
		{"nothing", UpdateRequest{File: "card.md"}, ErrNothingToUpdate},
		{"frontmatter", UpdateRequest{File: "card.md", Status: "DONE"}, ErrInvalidFrontmatter},
		{"invalid unset", UpdateRequest{File: "card.md", Unset: []string{"project"}}, ErrInvalidUnset},
		{"set and unset status", UpdateRequest{File: "card.md", Status: "DONE", Unset: []string{"status"}}, ErrInvalidUnset},
		{"set and unset order", UpdateRequest{File: "card.md", Order: number(1), Unset: []string{"order"}}, ErrInvalidUnset},
		{"set and unset tags", UpdateRequest{File: "card.md", Tags: []string{}, Unset: []string{"tags"}}, ErrInvalidUnset},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s := testStore(t)
			original := "---\nstatus: [\n---\nbody"
			writeTaskFile(t, s.Dir(), "card.md", original)
			if err := s.Apply(tc.req); !errors.Is(err, tc.want) {
				t.Fatalf("error=%v, want %v", err, tc.want)
			}
			after, err := os.ReadFile(filepath.Join(s.Dir(), "card.md"))
			if err != nil || string(after) != original {
				t.Fatalf("rejected update changed file: %q, %v", after, err)
			}
		})
	}
	// ErrEmptyClobber is a defensive invariant: validated requests always produce
	// content, or explicitly ask for an empty body. No public request reaches it.
	if ErrEmptyClobber.Error() != "Refusing to write an empty file over existing content" {
		t.Fatal("empty-clobber message changed")
	}
}
func TestApplyUnset(t *testing.T) {
	for _, key := range []string{"status", "order", "tags"} {
		t.Run(key, func(t *testing.T) {
			s := testStore(t)
			writeTaskFile(t, s.Dir(), "card.md", "---\nstatus: TODO\norder: 2\ntags: [urgent]\nproject: mk\n---\nbody")
			if err := s.Apply(UpdateRequest{File: "card.md", Unset: []string{key}}); err != nil {
				t.Fatal(err)
			}
			data, err := os.ReadFile(filepath.Join(s.Dir(), "card.md"))
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(data), key+":") || !strings.Contains(string(data), "project: mk") || !strings.HasSuffix(string(data), "body") {
				t.Fatalf("unexpected result %s", data)
			}
		})
	}
}
func TestApplyUnsetWithoutFrontmatter(t *testing.T) {
	s := testStore(t)
	original := "# Body\n\n---\n\nnotes\n"
	writeTaskFile(t, s.Dir(), "card.md", original)
	if err := s.Apply(UpdateRequest{File: "card.md", Unset: []string{"status", "order", "tags"}}); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(s.Dir(), "card.md"))
	if err != nil || string(data) != original {
		t.Fatalf("result=%q, err=%v", data, err)
	}
}
func TestApplyEmptyTagsRefreshesSnapshot(t *testing.T) {
	dir := t.TempDir()
	writeTaskFile(t, dir, "card.md", "---\nstatus: TODO\ntags: [urgent]\n---\nbody")
	s, err := Open(dir, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Apply(UpdateRequest{File: "card.md", Status: "DONE", Tags: []string{}}); err != nil {
		t.Fatal(err)
	}
	tasks := s.Snapshot().Tasks
	if len(tasks) != 1 || tasks[0].Status != "DONE" || len(tasks[0].Tags) != 0 {
		t.Fatalf("stale snapshot: %+v", tasks)
	}
	data, err := os.ReadFile(filepath.Join(dir, "card.md"))
	if err != nil || !strings.Contains(string(data), "tags: []") {
		t.Fatalf("missing empty tags: %s, %v", data, err)
	}
}
func TestApplyWrapsIOErrors(t *testing.T) {
	s := testStore(t)
	err := s.Apply(UpdateRequest{File: "absent.md", Status: "TODO"})
	if !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("not wrapped: %v", err)
	}
}

func TestGuardRejectsChangedAndConflictedFiles(t *testing.T) {
	s := testStore(t)
	path := filepath.Join(s.Dir(), "card.md")
	original := "---\nstatus: TODO\n---\n\n# Original\n"
	writeTaskFile(t, s.Dir(), "card.md", original)
	if err := s.Scan(); err != nil {
		t.Fatal(err)
	}
	hash := s.Snapshot().Tasks[0].Hash
	conflict := original + "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> branch\n"
	writeTaskFile(t, s.Dir(), "card.md", conflict)
	for _, tc := range []struct {
		hash *[32]byte
		want error
	}{{&hash, ErrChanged}, {nil, ErrConflictFile}} {
		if err := s.Apply(UpdateRequest{File: "card.md", Status: "DONE", ExpectedHash: tc.hash}); !errors.Is(err, tc.want) {
			t.Fatalf("apply: got %v, want %v", err, tc.want)
		}
	}
	got, err := os.ReadFile(path)
	if err != nil || string(got) != conflict {
		t.Fatalf("rejected update modified the file: %q, %v", got, err)
	}
}

func TestFrontmatterGoldenRoundTrip(t *testing.T) {
	for _, newline := range []string{"\n", "\r\n"} {
		s := testStore(t)
		first := "---\n# --- meta ---\nepic: a---b\nstatus: 'TODO' # progress\nwhen: 2026-12-04\ntags: [initial, other] # labels\nnotes: |\n    ---\n    indented text\n---\n\n# Body\n\n---\n"
		original := utf8BOM + strings.ReplaceAll(first, "\n", newline)
		writeTaskFile(t, s.Dir(), "card.md", original)
		path := filepath.Join(s.Dir(), "card.md")
		task, err := ParseTask(path)
		if err != nil || task.Epic != "a---b" || task.Heading != "Body" || task.Status != "TODO" {
			t.Fatalf("parse task: %+v, %v", task, err)
		}
		keys, err := FrontmatterKeys(path)
		if err != nil || keys["when"].Value != "2026-12-04" {
			t.Fatalf("frontmatter keys: %v, %v", keys, err)
		}

		hashes, err := s.ApplyBatchWithHashes([]UpdateRequest{{File: "card.md", Status: "DONE", Tags: []string{"finished", "other"}, ExpectedHash: &task.Hash}})
		if err != nil {
			t.Fatal(err)
		}
		want := strings.NewReplacer("'TODO'", "'DONE'", "[initial, other]", "[finished, other]").Replace(original)
		got, err := os.ReadFile(path)
		if err != nil || string(got) != want {
			t.Fatalf("round trip: got %q (%v), want %q", got, err, want)
		}
		if err := s.Apply(UpdateRequest{File: "card.md", Restore: []byte(original), ExpectedHash: &hashes[0]}); err != nil {
			t.Fatal(err)
		}
		got, err = os.ReadFile(path)
		if err != nil || string(got) != original {
			t.Fatalf("restore: %q, %v", got, err)
		}
	}
}

func TestFrontmatterOnlyRecognizesDelimiterLines(t *testing.T) {
	for _, input := range []string{
		"---note\nstatus: TODO\n---\nbody",
		"---\nstatus: TODO\n---more\nbody",
		"---\nstatus: TODO\n ---\nbody",
	} {
		task := parseTask("card.md", []byte(input))
		if task.RawBody != input || task.Status != "" {
			t.Fatalf("misread %q as frontmatter: %+v", input, task)
		}
	}
}
