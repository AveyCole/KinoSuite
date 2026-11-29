# KinoPose Runtime library

This folder is KinoPose's content library **on disk**, organised like
Poser's Runtime. It lives in `%USERPROFILE%\Documents\KinoPose\Runtime\`
after first run (the seed copy shipped next to the exe is copied there
once, and only files that are not already there are copied, so your
content is never overwritten). Drop files in, hit **Refresh** in the
app's Native Library panel, and they show up — and poses, expressions,
hand poses and outfits also appear in the app's **own Library pane**,
because the bridge adds them with `libAdd`.

## Folders — what is wired

| Folder | Format | What happens |
| --- | --- | --- |
| `Poses/` | JSON, see below | Added to the app's Library pane; click to apply (`applyPose`) |
| `Face/` | JSON, see below | Added to the Library pane; click to apply (`applyExpression`) |
| `Hands/` | JSON, see below | Added to the Library pane; click to apply (`applyHandPack`) |
| `Clothing/` | JSON, see below | Added to the Library pane; click to apply (`applyOutfitColors`) |
| `Figures/` | JSON, see below | Added to the Library pane and the figure row; click to switch (`applyDiskFigure`) |
| `Hair/` | JSON, see below | Added to the Library pane; click to apply (`applyDiskHair`) |
| `Props/` | JSON, see below | Added to the Library pane; click to place/remove (`applyDiskProp`) |
| `Lights/` | JSON, see below | Added to the Library pane; click to place/remove (`applyDiskLight`) or apply a rig preset (`applyDiskLightPreset`) |
| `Cameras/` | JSON, see below | Added to the Library pane; click to apply (`applyDiskCamera`) |
| `Materials/` | JSON, see below | Added to the Library pane; click to apply (`applyDiskMaterial`) |
| `Scenes/` | `kinopose-scene.json` | Click to load through the app's own scene loader |
| any folder | `.pz3` / `.cr2` / `.pp2` | Click to run the Poser subset importer (see below) |

A bad disk file cannot break the app: every applier validates its
input and returns an `error: …` status instead of throwing.

## Formats (all plain JSON)

Pose — `Poses/Walk.json` shape. `pose` is the same object as an entry
of the app's `POSES` map: bone rotations in degrees, plus `rootY` /
`rootRot`:

```json
{ "app": "KinoPose", "kind": "pose", "name": "Walk",
  "pose": { "bones": { "upperLeg.L": [-26, 0, 0],
                       "lowerLeg.L": [10, 0, 0],
                       "foot.L": [8, 0, 0] },
            "rootY": 0, "rootRot": 0 } }
```

Partial pose — same shape, plus a `scope` field (top level and
inside `pose`). Only the bones of that region are applied, on top of
the live pose; everything else is left alone. `scope` is one of
`arms`, `upper`, `lower`, `legs`, `head`. Without `scope` a pose
file applies whole-body (missing bones fall back to rest), exactly
like the app's own pose buttons.

```json
{ "app": "KinoPose", "kind": "pose", "name": "Arms — Reach up",
  "scope": "arms",
  "pose": { "scope": "arms",
            "bones": { "upperArm.L": [-16, 0, -158],
                       "upperArm.R": [-16, 0, 158] },
            "rootY": 0, "rootRot": 0 } }
```

Expression — `Face/Smile.json` shape:

```json
{ "app": "KinoPose", "kind": "expression", "name": "Smile",
  "expression": { "smile": 70, "blink": 0, "brows": 10,
                  "mouth": 0, "head": [0, 0, 3] } }
```

Hand pose — `Hands/Fist.json` shape:

```json
{ "app": "KinoPose", "kind": "hand", "name": "Fist",
  "hand": { "hand": [-55, 0, 15], "fore": -8 } }
```

Outfit — `Clothing/navy.json` shape (wardrobe colour slots):

```json
{ "app": "KinoPose", "kind": "outfit", "name": "Navy",
  "outfit": { "cHair": "#2b2b30", "cSkin": "#f0c09a", "cTop": "#2e4057",
              "cVest": "#1f2c3d", "cSkirt": "#8fa3bd" } }
```

Scene — save one in the app (Save Scene button); the file it
downloads is a `kinopose-scene.json` (`{ "app": "KinoPose",
"kind": "scene", ... }`). Drop it in `Scenes/` and click it in the
Native Library panel to load it back. A scene file may name disk
props and disk figures: they reload as long as their files are still
in `Runtime/` (the bridge wires them at startup, before any scene
loads). A scene naming a disk light preset that is not in `Runtime/`
keeps the current lighting instead of failing.

Figure — `Figures/Scout.json` shape. A disk figure is a named
**variant of a built-in builder** (same 17-bone skeleton, so poses,
IK and keyframes transfer). New geometry cannot be added this way.

```json
{ "app": "KinoPose", "kind": "figure", "name": "Scout",
  "base": "girl", "scale": 0.92,
  "outfit": { "cHair": "#3a2a18", "cSkin": "#e8b48c", "cTop": "#e6e0cf",
              "cVest": "#3d5a3a", "cSkirt": "#cfe0c0" },
  "hairStyle": "ponytail" }
```

`base` is one of `girl`, `mannequin`, `robot`, `child`, `brute`;
`scale` is 0.3–3 (default 1); `outfit` and `hairStyle` are optional.
The variant gets its own button in the figure row and a Library
entry, and its fingers/toes are injected like the built-ins. Limits:
the Girl-only morph sliders stay dimmed for variants (they check for
`type === 'girl'`), the variant does not appear in the second-figure
dropdown, and `scale` is fixed at first registration — changing it
later needs the app restarted (the file is re-read, the figure is
rebuilt).

Hair — `Hair/Ponytail-long.json` shape (style + the app's own hair
dials; only the Girl figure has hair to style):

```json
{ "app": "KinoPose", "kind": "hair", "name": "Long ponytail",
  "style": "ponytail", "length": 130, "thick": 110, "shine": 60,
  "color": "#6e3f1f" }
```

`style` is one of `long`, `bob`, `ponytail`, `bun`, `short`, `bald`;
`length`/`thick` are 0–200 (100 = as built), `shine` 0–100.

Prop — `Props/Pedestal.json` shape: a parts list of primitives,
built the same way as the built-in props. Clicking it again removes
it, like the built-in prop buttons.

```json
{ "app": "KinoPose", "kind": "prop", "name": "Pedestal",
  "position": [0.9, 0, -0.6], "rotationY": 15,
  "parts": [ { "shape": "box", "size": [0.5, 0.08, 0.5],
               "pos": [0, 0.04, 0], "color": "#7a5c38", "rough": 0.7 },
             { "shape": "cylinder", "size": [0.16, 0.2, 0.9],
               "pos": [0, 0.53, 0], "color": "#96754a", "rough": 0.7 } ] }
```

Shapes: `box` `[w,h,d]`, `cylinder` `[rTop,rBottom,h]`, `sphere`
`[r]`, `cone` `[r,h]` — sizes in metres. `pos`/`rot` (degrees) are
per part; `rough`/`metal` are 0–1. A prop name that collides with a
built-in prop (`chair`, `stool`, …) is refused.

Light — `Lights/Candle.json` shape: a placeable light, like the
Library's point lights. Clicking it again removes it.

```json
{ "app": "KinoPose", "kind": "light", "name": "Candle",
  "lightType": "point", "color": "#ffc98a", "intensity": 0.9,
  "position": [0.4, 0.9, 0.6], "distance": 4 }
```

`lightType` is `point` (default), `spot` (adds `angle` 0.1–1.5 and
`target` `[x,y,z]`), or `directional` (no bulb marker).

Light preset — `Lights/Moonlight-preset.json` shape: a full rig,
same fields as the app's `LIGHTS` presets. It is registered under
its name and added to the lighting dropdown, so scene files can
reference it too.

```json
{ "app": "KinoPose", "kind": "lightPreset", "name": "Moonlight",
  "key": 0.35, "fill": 0.12, "rim": 0.8, "hemi": 0.25,
  "exp": 1.0, "bg": "#141a26" }
```

Camera — `Cameras/Low-angle.json` shape: an orbit view, same
fields as the app's `VIEWS` entries plus an optional focal length.

```json
{ "app": "KinoPose", "kind": "camera", "name": "Low angle",
  "theta": 0.5, "phi": 1.65, "dist": 3.2, "ty": 0.7, "focal": 42 }
```

Material — `Materials/Chrome-vest.json` shape: one Material Room
surface, applied through the sliders. `finish` may replace
`rough`/`metal` with a `FINISHES` preset (`matte`, `satin`, `gloss`,
`metal`, `skin`).

```json
{ "app": "KinoPose", "kind": "material", "name": "Chrome vest",
  "mat": "vest", "color": "#c9a227", "rough": 30, "metal": 90,
  "opacity": 100, "glow": 0 }
```

`mat` is one of `skin`, `hair`, `top`, `vest`, `accent`, `skirt`,
`shoe`; `rough`/`metal`/`opacity`/`glow` are 0–100.

## Poser .pz3 / .cr2 / .pp2 import — documented subset

Drop a Poser file anywhere in `Runtime/` (or open one with the
panel's **Open file…** button, or the app's **Import Poser file**
button in the Motion tab) and it is imported through
`parsePoserText` / `importPoserText` in the app. **This is a subset,
not full Poser file compatibility.**

What it reads:

- **Figure pose rotations** — `actor` blocks and their `channel`
  entries (`name "<actor>:xRotate|yRotate|zRotate"`, `value` in
  degrees, `initValue` as fallback), mapped to the app's bones:
  `hip`→hips, `abdomen`→spine, `abdomen2`/`chest`→chest,
  `neck`→neck, `head`→head, `l/rCollar`/`l/rShldr`→upper arms,
  `l/rForeArm`→forearms, `l/rHand`→hands, `l/rThigh`→upper legs,
  `l/rShin`→lower legs, `l/rFoot`/`l/rToe`→feet. Hip `yTran` becomes
  the root height. The figure name guesses a base figure
  (`girl`/`victoria`/`female` → Girl, `mannequin`, `robot`,
  `child`, `brute`/`male` → Brute); anything else keeps the current
  figure.
- **Props** — `prop` blocks with `xTran`/`yTran`/`zTran`/`yRotate`
  channels. A prop whose name contains a built-in prop name
  (`chair`, `table`, …) places that built-in prop; anything else
  becomes a grey placeholder box at the prop's position.
- **Lights** — `light` blocks with `intensity`, `color` (three
  0–1 floats) and position channels, placed as point lights.
- **Cameras** — `camera` blocks with `focalLength` (mm → field of
  view for a 24 mm frame height) and position channels, converted
  to an orbit view around (0, 1, 0).

What it does **not** do: morphs, materials, IK, keyframes,
conforming clothing, or multi-figure scenes (only the first
figure's pose is applied). Rotation values are read as degrees and
applied as XYZ Euler — Poser's own rotation order is approximated,
so an imported pose can differ slightly from Poser's render.
Positions are scaled at 0.3 m per Poser unit (a Poser figure is
~6 units tall; the app's is 1.78 m) — an approximation. Actors the
mapper does not know are listed in the import status, not silently
dropped.

Seeds: `Scenes/Sample-pose.pz3` (a figure pose + chair + key light
+ camera) and `Figures/Sample-rig.cr2` (a character rig with
`initValue`/`value` channels).

## Generated library — tools/generate_content.py

Beyond the seeds above, 220 more files are generated by
`tools/generate_content.py` (run it again to regenerate; it skips
files that already exist unless `--force` is passed). Every file is
real content in the formats above — no padding, no random bytes —
and every file was validated against the appliers (bone names from
the app's 17-bone `BONE_DEFS`, angles in range, colours as `#rrggbb`,
light/material/surface enums checked):

- `Poses/`: +37 full poses (Salute, Curtsy, Lunge, Ballet, Arabesque,
  Cheer, Zombie, Propose, Warrior-II, Squat, Golf-swing, …) and +19
  partial poses (`scope` arms/upper/lower/legs/head).
- `Face/`: +16 expressions (Joy-laugh, Sob, Pout, Smirk, Fear, Yawn,
  Sing, Kiss, Dreamy, …).
- `Hands/`: +14 hand packs with per-finger curls (Counting-1/2/4/5,
  Gun, Horns, Call-me, Piano, Typing, Hold-cup, …).
- `Hair/`: +24 (all 6 styles × 4 colour/length variants).
- `Clothing/`: +20 outfit palettes (Midnight, Crimson-gala, Sage,
  Cobalt, Ember, Mono, Plum, Desert, …).
- `Figures/`: +12 variants across all five bases (Mira, June, Poppy,
  Ivy on Girl; Oak, Birch on Mannequin; Bolt, Cog on Robot; Pip, Wren
  on Child; Bram, Gus on Brute).
- `Props/`: +20 parts-built props (Bench, Table, Bookshelf, Lamp-post,
  Throne, Bed, Desk, Fountain, Arch, …).
- `Lights/`: +12 placeable lights and +8 rig presets (Dawn, Noon,
  Dusk, Studio, Theatre, Night, Candlelit, Overcast).
- `Cameras/`: +10 (Portrait-close, Full-body, Top-down, Dutch-angle,
  Over-shoulder, Wide-establishing, Low-hero, Bird-eye, Macro-face,
  Three-quarter).
- `Materials/`: +18 (Leather-jacket, Silk-dress, Porcelain-skin,
  Gold-trim, Glass-shoes, Neon-accent, Mirror-chrome, …).
- `Scenes/`: +6 `kinopose-scene.json` scenes (Salute-on-the-pedestal,
  Curtsy-in-the-garden, Archer-at-dusk, Knight-on-throne,
  Ballet-studio, Scholar-at-desk) and +4 `.pz3` scenes in the Poser
  subset format.

Total Runtime: 245 files (24 seeds + 220 generated + this README).

## Seeds included

- `Poses/`: Stand, Walk, Sit, T-Pose, Wave, Bow — extracted verbatim
  from the app's own pose data.
- `Face/`: Smile, Surprised, Angry, Sad.
- `Hands/`: Fist, Point, Open palm, Thumbs up.
- `Clothing/`: Navy.
- `Figures/`: Scout (Girl variant, 0.92 scale, ponytail);
  `Sample-rig.cr2` (Poser subset sample).
- `Hair/`: Long ponytail.
- `Props/`: Pedestal.
- `Lights/`: Candle (point light), Moonlight (rig preset).
- `Cameras/`: Low angle.
- `Materials/`: Chrome vest.
- `Scenes/`: `Sample-pose.pz3` (Poser subset sample).
