# Daytrail

Quick timestamped jots, a to-do tray and a daily stream for Obsidian. Everything is stored as plain bullets inside your existing daily notes, so your data stays readable without the plugin.

## Features

- Jot box with Enter to log, inline `#tags`, and a To do toggle.
- Type `[[` to search your vault and link a note while you write. Type `#` for tag suggestions.
- Click any jot to edit it, add sub jots, or delete it.
- Highlight important jots and find them in Review.
- Links tab collects jots and sub jots containing web URLs.
- To-do tray with Now and Later lists, checked off straight from the tray.
- Stream of the last days, grouped by day and collapsible.
- Review tab: tick entries as reviewed (single entry, whole day, or everything in range).
- Overview tab with counts, an activity chart, top tags and most linked notes.
- Search across all daily notes, including `#tags` and `[[links]]`.

## Note format

```
- 09:00 A jot with a [[link]] and a #tag
	- a sub jot
- [ ] 10:15 A task
- [x] 10:15 A finished task
```

The plugin writes three markers itself: `#reviewed` (Review tab), `#later` (Later list in the tray), and `#highlight` (important jots).

## Setup

Open Settings, then Daytrail, and pick the folder your Daily notes plugin uses. The date format must match the one used for your daily note file names. "Copy settings" reads both from the core Daily notes plugin.

## File access

Daytrail parses daily-note contents only from the folder configured above. When it creates a missing daily note, it may also read the template configured in Obsidian's core Daily notes plugin. The `[[` note suggester searches Markdown file names and paths across the vault so it can suggest link targets; it does not read those notes' contents.

## Manual install

Download `main.js`, `manifest.json` and `styles.css` from the latest release into `<vault>/.obsidian/plugins/daytrail/`, then enable the plugin.

## Development

`dev/index.html` runs the plugin in a browser against a fake in-memory vault:

```
python3 -m http.server 5180
```

Then open http://localhost:5180/dev/index.html.

## License

MIT
