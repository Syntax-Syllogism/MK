package tui

import (
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
)

func screen(m *Model) string { return ansi.Strip(m.View().Content) }

func wantScreen(t *testing.T, m *Model, present, absent string) {
	t.Helper()
	got := screen(m)
	if !strings.Contains(got, present) {
		t.Errorf("screen is missing %q:\n%s", present, got)
	}
	if absent != "" && strings.Contains(got, absent) {
		t.Errorf("screen still shows %q:\n%s", absent, got)
	}
}

func TestViewDrawsActiveInput(t *testing.T) {
	m := newTestModel(t)
	m.Update(tea.WindowSizeMsg{Width: 100, Height: 30})
	m.startSearch()
	searchLine := ansi.Strip(m.search.View())
	wantScreen(t, m, searchLine, "")
	// Search takes keys ahead of tags, so the tag popup must not cover it.
	m.startTags(m.currentFile())
	wantScreen(t, m, searchLine, "TAGS · ")
	m.search = nil
	wantScreen(t, m, "TAGS · ", "")
	m.startSearch()
	m.startPalette()
	wantScreen(t, m, "COMMAND PALETTE", "TAGS · ")
	if lines := strings.Split(screen(m), "\n"); strings.HasPrefix(lines[len(lines)-1], strings.TrimSpace(searchLine)) {
		t.Errorf("search input drawn under the palette: %q", lines[len(lines)-1])
	}
}

func TestViewRestoresContextAfterHelp(t *testing.T) {
	for _, tc := range []struct {
		name string
		keys []string
		want string
	}{
		{"palette", []string{":"}, "COMMAND PALETTE"},
		{"tags", []string{"t"}, "TAGS · "},
		{"board", nil, "TODO"},
		{"preview", []string{"enter"}, "a.md"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := newTestModel(t)
			m.Update(tea.WindowSizeMsg{Width: 100, Height: 30})
			for _, k := range tc.keys {
				press(m, k)
			}
			before := screen(m)
			wantScreen(t, m, tc.want, "")
			press(m, "?")
			if m.activeInput() != inputHelp {
				t.Fatalf("context = %v, want help", m.activeInput())
			}
			wantScreen(t, m, ansi.Strip(strings.SplitN(m.overlay.View(), "\n", 2)[0]), "COMMAND PALETTE\n")
			if screen(m) == before {
				t.Fatal("help did not replace the view")
			}
			press(m, "esc")
			if got := screen(m); got != before {
				t.Errorf("view after help:\n%s\nwant:\n%s", got, before)
			}
		})
	}
}

func TestResizeWithActiveInput(t *testing.T) {
	const width, height = 60, 20
	resize := func(m *Model) { m.Update(tea.WindowSizeMsg{Width: width, Height: height}) }
	open := func(t *testing.T, keys ...string) *Model {
		t.Helper()
		m := newTestModel(t)
		m.Update(tea.WindowSizeMsg{Width: 120, Height: 40})
		for _, k := range keys {
			press(m, k)
		}
		return m
	}
	fits := func(t *testing.T, m *Model) {
		t.Helper()
		lines := strings.Split(screen(m), "\n")
		if len(lines) > height {
			t.Errorf("%d lines, want at most %d", len(lines), height)
		}
		for _, line := range lines {
			if ansi.StringWidth(line) > width {
				t.Errorf("line wider than %d: %q", width, line)
			}
		}
	}
	for _, help := range []bool{false, true} {
		suffix := ""
		if help {
			suffix = " under help"
		}
		cover := func(m *Model) {
			if help {
				press(m, "?")
			}
		}
		t.Run("search"+suffix, func(t *testing.T) {
			m := open(t, "/")
			cover(m)
			resize(m)
			if got := m.search.Width(); got != width-3 {
				t.Errorf("search width = %d, want %d", got, width-3)
			}
			fits(t, m)
		})
		t.Run("filter find"+suffix, func(t *testing.T) {
			m := open(t, "f", "/")
			if m.filterFind == nil {
				t.Fatal("filter find did not open")
			}
			cover(m)
			resize(m)
			if got := m.filterFind.Width(); got != width-14 {
				t.Errorf("filter find width = %d, want %d", got, width-14)
			}
			fits(t, m)
		})
		t.Run("preview"+suffix, func(t *testing.T) {
			m := open(t, "enter")
			cover(m)
			resize(m)
			if got := m.preview.viewport.Width(); got != width {
				t.Errorf("preview width = %d, want %d", got, width)
			}
			fits(t, m)
		})
		for name, key := range map[string]string{"palette": ":", "tags": "t"} {
			t.Run(name+suffix, func(t *testing.T) {
				m := open(t, key)
				cover(m)
				resize(m)
				fits(t, m)
			})
		}
	}
	t.Run("help", func(t *testing.T) {
		m := open(t, "?")
		resize(m)
		if m.overlay.Width() != width || m.overlay.Height() != height-2 {
			t.Errorf("overlay = %dx%d, want %dx%d", m.overlay.Width(), m.overlay.Height(), width, height-2)
		}
		fits(t, m)
	})
}
