# Holo Graph

Explore your Obsidian vault as a glowing holographic sphere. Notes sit on the surface, links arc between them, and three modes turn the graph into a tool: find routes between ideas, scan the vault for problems, and build new connections.

![Navigator mode](https://raw.githubusercontent.com/Viseth404/obsidian-holo-graph/main/docs/navigator.png)

## Modes

| Mode | Color | What it does |
| --- | --- | --- |
| **Navigator** | Amber | Finds routes and shows where you left off |
| **Sentinel** | Red | Scans for problems in your vault |
| **Architect** | Cyan | Suggests and builds new links |

### Navigator: assist and navigate

- **Pathfinder.** Click one note, then another. The shortest chain of links between them lights up, and the side panel lists every step.
- **Briefing.** Notes you edited in the last few days pulse, so you can pick up where you left off.
- **Top hubs.** The three most connected notes in your vault.

### Sentinel: scan and critique

![Sentinel mode](https://raw.githubusercontent.com/Viseth404/obsidian-holo-graph/main/docs/sentinel.png)

- **Integrity score.** A score from 0 to 100% based on orphans, broken links and stale notes.
- **Orphans.** Notes with no links in or out pulse red.
- **Broken links.** Links to notes that don't exist yet appear as dashed ghosts. Press **Create** to make the missing note.
- **Decay.** Notes you haven't touched for a long time glitch and fade.

Sentinel always shows orphans, even if you hide them in settings.

### Architect: build and connect

![Architect mode](https://raw.githubusercontent.com/Viseth404/obsidian-holo-graph/main/docs/architect.png)

- **Blueprint.** Notes regroup into rings by their most specific tag, or by folder when they have no tags.
- **Suggested links.** Holo Graph looks for places where one note mentions another note's title without linking to it. Each one appears as a dashed arc. Press **Link** to turn that mention into a real link. The plugin uses your vault's link format (wikilinks or Markdown) and leaves headings, code and existing links alone.
- **Forge.** Click a note, then press **Forge linked note** to create a new note next to it that links back.

Holo Graph renders with WebGL ([Three.js](https://threejs.org)). It is crisp by default; raise **Glow strength** in settings to make lines and notes bloom like light. Colors crossfade when you switch modes.

## Galaxy view

![Galaxy view](https://raw.githubusercontent.com/Viseth404/obsidian-holo-graph/main/docs/galaxy.png)

Big vaults get crowded on one sphere. Galaxy view splits your notes into groups of notes that link to each other a lot, and shows each group as its own small sphere. A home or index note that links to everything doesn't merge the groups together. Links between groups are bundled into one arc, brighter when there are more of them. Notes with no links go into an **Unlinked** sphere, and very small groups are collected in **Small groups**.

- Switch with the **Sphere / Galaxy** buttons at the bottom, or the **Toggle galaxy view** command.
- Click a sphere (or a note in it) to fly into that group. Every mode works inside it. Press **‹ Galaxy** to go back.
- Searching or picking a note in the side panel flies to the group that note is in.
- The view opens as a galaxy when your vault has more notes than **Galaxy view above** (150 by default).

## Controls

| Action | Result |
| --- | --- |
| Drag empty space | Rotate the sphere |
| Drag a note | Move it anywhere on the sphere, even around to the back. It stays pinned where you drop it |
| Right-click a note | Open it, or unpin it so the layout can move it again |
| Scroll | Zoom |
| Click | Select a note (in Navigator, the first click sets the start and the second sets the end) |
| Double-click | Open the note |
| Search box, then Enter | Jump to the first match |
| Escape in the search box | Clear the search and selection |

## Commands

- **Open graph view**
- **Switch to Navigator mode**
- **Switch to Sentinel mode**
- **Switch to Architect mode**
- **Toggle galaxy view**
- **Reset moved notes**

You can also open the view from the globe icon in the ribbon.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| Mode | Navigator | Mode the view opens in |
| Briefing window | 3 days | Navigator: notes edited within this window pulse |
| Decay after | 60 days | Sentinel: notes untouched this long are marked as decaying |
| Mention scan limit | 800 | Architect: how many recent notes are scanned for unlinked mentions |
| Moved notes | None | Shows how many notes you pinned by dragging, with a button to reset them all |
| Galaxy view above | 150 | Open as a galaxy of groups when the vault has more notes than this. 0 always opens the single sphere |
| Show tags as nodes | Off | Tags appear as diamonds linked to their notes |
| Show orphan notes | On | Include notes with no links |
| Excluded folders | `node_modules, .git, dist, build, .next, .venv, vendor` | Folder names to skip anywhere in the vault |
| Navigator / Sentinel / Architect color | Amber / red / cyan | Pick any color per mode. The reset button restores the built-in color |
| Glow strength | 0 | How much light blooms around notes and lines. 0 is crisp, with no glow |
| Intro animation | On | Zoom in and assemble the sphere when the view opens |
| Zoom to focused note | On | Zoom in when you select a note, and back out when you clear it |
| Rotation speed | 1 | Set to 0 to stop the idle spin |
| Hologram density | 1 | Lower this if the view feels slow |

## Installation

### From the community plugin browser

1. Open **Settings → Community plugins** and turn off restricted mode.
2. Select **Browse** and search for **Holo Graph**.
3. Select **Install**, then **Enable**.

### Manually

1. Download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/Viseth404/obsidian-holo-graph/releases/latest).
2. Copy them into `<your vault>/.obsidian/plugins/holo-graph/`.
3. Reload Obsidian and enable **Holo Graph** under **Settings → Community plugins**.

## Privacy

Holo Graph works only with files in your vault. It makes no network requests and collects no data. It changes your notes only when you press **Link**, **Create** or **Forge linked note**.

## Development

```bash
npm install
npm run dev     # rebuild on change
npm run build   # type-check and build main.js
npm run lint
```

To test in a vault, link or copy this folder into `<vault>/.obsidian/plugins/holo-graph/`.

### Releasing

1. Run `npm version patch` (or `minor` / `major`). This updates `manifest.json`, `versions.json` and `package.json` and creates a tag without a `v` prefix.
2. Run `git push --follow-tags`.
3. The release workflow builds the plugin and creates a draft release with `main.js`, `manifest.json` and `styles.css`. Review it and publish.

## License

[MIT](LICENSE)
