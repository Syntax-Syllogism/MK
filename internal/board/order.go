package board

import (
	"cmp"
	"errors"
	"math"
	"slices"
	"strings"
)

// ByOrder puts unset orders last. Filename ties sort by byte order.
func ByOrder(a, b Task) int {
	ao, bo := math.Inf(1), math.Inf(1)
	if a.Order != nil {
		ao = *a.Order
	}
	if b.Order != nil {
		bo = *b.Order
	}
	if c := cmp.Compare(ao, bo); c != 0 {
		return c
	}
	return strings.Compare(a.File, b.File)
}

// ComputeOrder interpolates between neighbours, or steps past a sole neighbour.
func ComputeOrder(prev, next *float64) float64 {
	if prev != nil && next != nil {
		return (*prev + *next) / 2
	}
	if prev != nil {
		return *prev + 1
	}
	if next != nil {
		return *next - 1
	}
	return 1
}

// DropOrder uses the full column, sorted by ByOrder, excluding the moving card.
// beforeFile is the visible card below the drop; lastVisibleFile is used for end drops.
// When a drop follows an unordered card, updates assigns numeric orders to
// the unordered tail. Callers must apply these updates along with the returned
// order for the moving card. The input column is not modified.
func DropOrder(column []Task, beforeFile, lastVisibleFile string) (order float64, updates []UpdateRequest) {
	neighbour := beforeFile
	if neighbour == "" {
		neighbour = lastVisibleFile
	}
	if neighbour == "" {
		return ComputeOrder(nil, nil), nil
	}
	insertion := slices.IndexFunc(column, func(task Task) bool { return task.File == neighbour })
	if insertion < 0 {
		return ComputeOrder(nil, nil), nil
	}
	if beforeFile == "" {
		insertion++
	}
	if insertion > 0 && column[insertion-1].Order == nil {
		column = cloneTasks(column)
		var previous *float64
		for i := range column {
			if column[i].Order == nil {
				value := ComputeOrder(previous, nil)
				column[i].Order = &value
				updates = append(updates, UpdateRequest{File: column[i].File, Order: &value})
			}
			previous = column[i].Order
		}
	}
	var prev, next *float64
	if insertion > 0 {
		prev = column[insertion-1].Order
	}
	if insertion < len(column) {
		next = column[insertion].Order
	}
	return ComputeOrder(prev, next), updates
}

var ErrInvalidDrop = errors.New("invalid drop target")

// Move resolves visible neighbours against the full on-disk column and applies
// the moving card and any unordered-tail updates in the same store operation.
func (s *Store) Move(file, status, beforeFile, lastVisibleFile string, expected *[32]byte) error {
	if _, err := s.TaskPath(file); err != nil {
		return err
	}
	s.ioMu.Lock()
	defer s.ioMu.Unlock()
	tasks, err := s.readTasks()
	if err != nil {
		return err
	}
	s.mu.Lock()
	s.tasks = tasks
	columns := s.columns
	s.mu.Unlock()

	if !slices.Contains(columns, status) || (beforeFile != "" && lastVisibleFile != "") {
		return ErrInvalidDrop
	}
	var moving *Task
	var column []Task
	for i := range tasks {
		task := &tasks[i]
		if task.File == file {
			moving = task
		} else if Section(*task, columns) == status {
			column = append(column, *task)
		}
	}
	if moving == nil || (expected != nil && moving.Hash != *expected) {
		return ErrChanged
	}
	if moving.Status == StatusConflict {
		return ErrConflictFile
	}
	neighbour := beforeFile
	if neighbour == "" {
		neighbour = lastVisibleFile
	}
	if neighbour != "" && !slices.ContainsFunc(column, func(task Task) bool { return task.File == neighbour }) {
		return ErrChanged
	}

	slices.SortFunc(column, ByOrder)
	order, updates := DropOrder(column, beforeFile, lastVisibleFile)
	if len(updates) == 0 && moving.Status == status && moving.Order != nil && *moving.Order == order {
		return nil
	}
	hashes := make(map[string][32]byte, len(column))
	for _, task := range column {
		hashes[task.File] = task.Hash
	}
	for i := range updates {
		hash := hashes[updates[i].File]
		updates[i].ExpectedHash = &hash
	}
	updates = append(updates, UpdateRequest{File: file, Status: status, Order: &order, ExpectedHash: &moving.Hash})
	_, err = s.applyBatchLocked(updates)
	return err
}

// Section returns CONFLICT, a configured column, or the diagnostic OTHER bucket.
func Section(t Task, columns []string) string {
	if t.Status == StatusConflict {
		return StatusConflict
	}
	if t.ParseError == "" && slices.Contains(columns, t.Status) {
		return t.Status
	}
	return StatusOther
}

type SectionInfo struct {
	Name      string
	Droppable bool
}

// Sections uses all tasks so filtering never removes diagnostic sections.
func Sections(s Snapshot) []SectionInfo {
	conflict, other := false, false
	for _, t := range s.Tasks {
		switch Section(t, s.Columns) {
		case StatusConflict:
			conflict = true
		case StatusOther:
			other = true
		}
	}
	var sections []SectionInfo
	if conflict {
		sections = append(sections, SectionInfo{StatusConflict, false})
	}
	for _, c := range s.Columns {
		sections = append(sections, SectionInfo{c, true})
	}
	if other {
		sections = append(sections, SectionInfo{StatusOther, false})
	}
	return sections
}

// SortForTable returns a copy ordered by displayed section, then ByOrder.
func SortForTable(tasks []Task, columns []string) []Task {
	ranks := map[string]int{StatusConflict: 0, StatusOther: len(columns) + 1}
	for i, c := range columns {
		ranks[c] = i + 1
	}
	result := cloneTasks(tasks)
	slices.SortFunc(result, func(a, b Task) int {
		if c := cmp.Compare(ranks[Section(a, columns)], ranks[Section(b, columns)]); c != 0 {
			return c
		}
		return ByOrder(a, b)
	})
	return result
}
