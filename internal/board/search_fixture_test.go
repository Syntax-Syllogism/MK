package board

import (
	"encoding/json"
	"os"
	"testing"
)

// testdata/search.json is shared with board.test.cjs so the web board and the
// TUI agree on what search text matches beyond ASCII.
func TestFilterSearchFixture(t *testing.T) {
	data, err := os.ReadFile("../../testdata/search.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Cases []struct {
			Name  string `json:"name"`
			Query string `json:"query"`
			Task  Task   `json:"task"`
			Match bool   `json:"match"`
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
			if got := (Filter{Query: tc.Query}).Visible(tc.Task); got != tc.Match {
				t.Errorf("Visible(%+v) with query %q = %v, want %v", tc.Task, tc.Query, got, tc.Match)
			}
		})
	}
}
