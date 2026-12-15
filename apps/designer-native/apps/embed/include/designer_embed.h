/*
 * The Designer inside another app's window: libdesigner_embed.dylib draws the whole design tool into a CAMetalLayer
 * the host owns, and the host sends it the input of the view that layer is in. Every function is called on the main
 * thread. The host finds the symbols by name (dlsym); this file is their one description. The calls and their JSON
 * are the timeline editor's (apps/editor-native/apps/embed/include/filmcraft_embed.h) under another prefix, so one
 * host view drives either.
 *
 * Lengths are in points, with the origin at the view's top left corner.
 */
#ifndef DESIGNER_EMBED_H
#define DESIGNER_EMBED_H

/*
 * Makes the Designer. `metal_layer` is a CAMetalLayer* the host keeps alive until dg_embed_destroy.
 * `config_json`:
 *   {"width": 1200, "height": 700, "scale": 2,
 *    "controlPort": 51234, "controlToken": "<64 hex>",   the loopback control server: JSON lines
 *                                                         {"token","id","method","params"} in,
 *                                                         {"id","ok","result"|"error"} out
 *    "dataDir": "<folder>"}                              where the person's preferences are kept (optional)
 * Returns NULL when it could not start; dg_embed_last_error() says why.
 */
void *dg_embed_create(void *metal_layer, const char *config_json);

/* Why the last dg_embed_create returned NULL. Valid until the next dg_embed_create. Never NULL. */
const char *dg_embed_last_error(void);

void dg_embed_destroy(void *designer);

/*
 * One thing that happened in the host's view, as JSON. Does not draw: the next dg_embed_frame takes it in.
 * `mods` is a sum of 1 Shift, 2 Control, 4 Option, 8 Command.
 *
 *   {"t":"resize","w":1200,"h":700,"scale":2}
 *   {"t":"visible","on":true}                  off: frames still run (the control server is answered), nothing is drawn
 *   {"t":"theme","dark":true,"system":false}   the resolved appearance and whether Settings follows the system
 *   {"t":"focus","on":true}                    the view has the keyboard
 *   {"t":"move","x":10,"y":20}
 *   {"t":"button","x":10,"y":20,"b":0,"down":true,"mods":0}      b: 0 left, 1 right, 2 middle
 *   {"t":"leave"}                              the pointer left the view
 *   {"t":"scroll","dx":0,"dy":-12,"precise":true,"mods":0}       precise: points (a trackpad), else lines (a wheel)
 *   {"t":"zoom","f":1.02}                      a pinch: the factor since the last one
 *   {"t":"key","code":0,"chars":"a","down":true,"repeat":false,"mods":8}
 *                                              code: the NSEvent keyCode; chars: charactersIgnoringModifiers
 *   {"t":"mods","mods":8}                      flagsChanged
 *   {"t":"text","s":"a"}                       text the input system committed (insertText:)
 *   {"t":"preedit","s":"´"}                    text being composed (setMarkedText:); "" ends it
 *   {"t":"files","phase":"hover","paths":["/a.png"],"x":10,"y":20}   phase: hover, drop or cancel
 */
void dg_embed_event(void *designer, const char *event_json);

/*
 * Runs one frame and draws it. Returns JSON the Designer owns, valid until the next call with this Designer:
 *   {"after": 16,            milliseconds until it wants the next frame: 0 at once, -1 not before it wakes the host
 *    "cursor": "default",    default, none, pointer, text, crosshair, grab, grabbing, not-allowed, ew-resize,
 *                            ns-resize, move, wait
 *    "ime": {"x":1,"y":2,"w":3,"h":18},   where text is being typed, for the input system's window; null when nowhere
 *    "designerExport": {"path":"...", "frames":3, "videos":1},   the current document's slides and how many export as MP4
 *    "themeChoice": "light"}               only when the user asks the host to switch to light, dark or system
 */
const char *dg_embed_frame(void *designer);

/* `wake(user)` is called, from any thread, when the Designer wants a frame now. */
void dg_embed_set_wake(void *designer, void (*wake)(void *user), void *user);

/*
 * The Designer without a window: the engine's whole command line on `argv` (the arguments after the program's own
 * name), from any thread of a process that made no Designer. Returns the exit code: 0 success, 1 a command failed,
 * 2 a usage error. The app's ct-designer program is this call (cli/main.c).
 */
int dg_cli_main(int argc, const char *const *argv);

#endif
