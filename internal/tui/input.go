package tui

type inputContext string

const (
	inputBoard       inputContext = "Board"
	inputTable       inputContext = "Table"
	inputPreview     inputContext = "Preview"
	inputFilter      inputContext = "Filter panel"
	inputHelp        inputContext = "Help"
	inputLogs        inputContext = "Logs"
	inputPalette     inputContext = "Palette"
	inputPreviewFind inputContext = "Preview find"
	inputFilterFind  inputContext = "Chip find"
	inputSearch      inputContext = "Search"
	inputTags        inputContext = "Tag popup"
	inputGrab        inputContext = "Grab"
)

func (m *Model) activeInput() inputContext {
	return m.inputForMode(m.mode)
}

// Help can resolve the suspended mode to describe the keys it covered.
func (m *Model) inputForMode(current mode) inputContext {
	switch {
	case current == modeHelp:
		return inputHelp
	case m.palette != nil:
		return inputPalette
	case current == modeLogs:
		return inputLogs
	case current == modePreview && m.preview.find != nil:
		return inputPreviewFind
	case m.filterFind != nil:
		return inputFilterFind
	case m.search != nil:
		return inputSearch
	case m.tags != nil:
		return inputTags
	case m.grab != nil:
		return inputGrab
	}
	switch current {
	case modePreview:
		return inputPreview
	case modeFilter:
		return inputFilter
	case modeTable:
		return inputTable
	default:
		return inputBoard
	}
}
