# Motion in Designer

Select a layer inside a slide in the Mac app and choose **Animate**. The panel plays the slide as it will render. Scrub to inspect a moment. **Play with sound** starts from the beginning with the export mix. The normal Play button loops silently. Turn off **Auto preview** to leave playback paused after edits.

## Try it

1. Select text. Pick one of its words, or select a phrase while editing the text. Set the ink colour and choose **Underline** or **Circle**.
2. Drag the timing bar to move the action. Pull either end to stretch it. **Snap** rounds the moving edge to 50 ms. **Loop range** uses Start and Length.
3. Select a layer and use **Track point** to follow a feature in the preview. Select a point with a distinctive texture. Open **Path and video keys** to correct the offsets. A track is a series of editable positions. Tracking can lose a feature behind another object or during a cut.
4. Choose **Set poster** at the desired moment. **More exports** offers PNG posters and a timeline alongside the regular mixed PNG and MP4 download. **Export selected slides** creates a movie from the selection, including slides in selected sections. **Export whole page** includes all visible slides. Both follow the slide order in Designer. Stills use their own duration when set and otherwise default to three seconds. Fit 9:16 preserves the aspect ratio and adds space around the picture.
5. In Content Workshop, Preview shows the saved slides for a linked carousel. After a movie export, the corresponding slide plays there. **Open in Designer** focuses that frame by ID.

Use **Draw** on the preview for a new freehand path with its recorded timing. A vector can also be drawn on or erased over time. A bound mark follows its target during playback and export. When a phrase becomes ambiguous, select the path and use **Attach** to choose the new target. **Keyframes** opens the native timeline for individual properties and clips.

The Animator menu on a selected slide lists compositions that have a rendered clip. A transparent composition keeps the compressed movie and a transparent poster in one layer. Refreshing the layer preserves its crop, image adjustments, other fills and motion keys. Select the layer to open its source or update it. Existing renders remain in the document until you update them.

## Working from an assistant

The open Designer window exposes the working document, including unsaved changes. Each capability is independent. The same data and rendering paths also work from a local file.

| Tool | Inputs and result |
| --- | --- |
| `design_motion` | Design ID and optional frame ID. Returns the view, document ID, revision, selection, layer geometry, motion, paths, text and audio tracks. Request `commands: true` for the live catalogue, or an audio track ID and bin duration for peak measurements. |
| `design_apply` | Design ID, view, document ID, revision and edits. A batch has one undo step. If the document has changed the edit returns a conflict. |
| `design_look` | Design ID, frame ID, times in milliseconds and an optional width. Returns images of the requested moments. |
| `design_export` | Design ID and optional frame IDs. Saves the document and returns the rendered media links in slide order. |

An edit can use an engine command directly, for example `{"command":"motion.keyframe","params":{"ids":[8],"property":"Opacity","time":400}}`. The local engine command catalogue, scripts, raw media tools and file interface stay available independently. The convenience operations below have no required order or style.

## Local files

```sh
ct-designer animate design.figcraft request.json --out edited.figcraft
ct-designer sequence edited.figcraft --out slides.mp4 --hold 3000
ct-designer sequence edited.figcraft --out selection.mp4 --page 1 --frame 4 --frame 7
```

The sequence command uses the first page by default. Repeat `--frame` to select slides in that page’s reading order.

For inspection omit `--out` and supply an empty JSON object, or use `{"frame":4,"times":[0,250,600],"width":480}` for PNG frames. Supply `--font` for a font file. For an edit, replace the example IDs with IDs from the document.

```json
{
  "label": "Emphasize a phrase and move the diagram",
  "edits": [
    {"op":"set","node":4,"values":{"duration":2800,"poster":1800}},
    {"op":"mark","node":8,"kind":"Underline","range":[0,5],"start":200,"duration":450,"colour":"#ef5036"},
    {"op":"set","node":12,"values":{"x":[{"ms":0,"value":-42},{"ms":650,"value":0}]}},
    {"op":"move","node":12,"kind":"Fade","duration":300}
  ]
}
```

Times are in milliseconds. A text range counts Unicode characters from zero, excluding the end. Path coordinates are in slide units. `x` and `y` are offsets, `from` and `to` are fractions of path length, and `source` maps slide time to video time. Speed changes also change audio pitch. Holds and freezes are silent. Each key can include its own native easing. Null clears a field. A selected layer can be shifted to a known word or beat with `{"op":"sync","node":12,"ms":860,"label":"word"}`.

The timeline download includes the slide files and an OpenTimelineIO document. Extract them together before import. Each slide is a media clip with the design revision and frame ID in its metadata. Individual artwork and motion keys stay in the source design.
