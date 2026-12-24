package board

import (
	"encoding/json"
	"os"
	"testing"
)

// testdata/sections.json is shared with board.test.cjs so the web board and the
// TUI agree on where each kind of card goes.
func TestSection(t *testing.T) {
	data, err := os.ReadFile("../../testdata/sections.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Columns []string `json:"columns"`
		Cases   []struct {
			Name    string `json:"name"`
			Task    Task   `json:"task"`
			Section string `json:"section"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	if len(fixture.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, tc := range fixture.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			if got := Section(tc.Task, fixture.Columns); got != tc.Section {
				t.Errorf("Section(%+v) = %q, want %q", tc.Task, got, tc.Section)
			}
		})
	}
}
