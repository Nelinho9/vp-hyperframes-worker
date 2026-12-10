/**
 * hyperframesAnimation.ts — Vendored digest of the `hyperframes-animation` skill.
 *
 * NOTICE: Apache License 2.0 — see ./NOTICE.md.
 * Condensed from: SKILL.md + rules-index.md (the shared contract) +
 * blueprints-index.md (menu only). Bundled as a string constant because
 * Supabase Edge Functions have no runtime filesystem access (V4-3f.1 / C2).
 *
 * Consumed by composeSystemPrompt() for the VISUAL and BUILD steps.
 *
 * Fluid-easing / kinetic-text / cinematic-transition guidance added
 * 2026-12-10 (Video Motion initiative, Task 3 / F1 audit): grounded ONLY in
 * the confirmed engine contract (hyperframes CLI 0.7.109 + GSAP 3.14.2,
 * gsap_non_transform_motion lint, /restructure transition vocabulary).
 * Shader transitions are internal to the render engine — NOT LLM-accessible
 * (see docs/superpowers/evidence/video-motion-threejs/F1/receipt.md).
 */

export const HYPERFRAMES_ANIMATION_SKILL = `
# HyperFrames Animation — motion contract (vendored digest)

GSAP is the default runtime. All motion runs on ONE paused, seek-safe,
deterministic GSAP timeline registered on window.__timelines. Pick 2-4
atomic motion rules per scene and glue them together on that single timeline.

## The contract — every animation assumes this
- ONE paused GSAP timeline (never autoplay, never a second timeline),
  registered on window.__timelines["<composition-id>"].
- Seek-safe BOTH directions: use fromTo with explicit from-states (correct at
  t=0 under seek; immediateRender: false when re-owning a target), absolute
  values only — never relative "+=" tweens; state must be readable as a pure
  function of timeline time, no mutable trackers.
- Deterministic: no Math.random(), no Date.now() — index-derived
  pseudo-random and baked schedules only; finite repeats, never repeat: -1.
- Animate transforms and paint-only properties — width/height/top/left tweens
  are forbidden (use scale/translate proxies, masks, or anchored expansion).
- Cap group staggers so an arrival reads as one beat (items × stagger ≤ ~0.5s).
- No CSS transition on animated elements; hint compositors with
  will-change: transform where many tweens run at once.
- Pre-calculated layout constants — never derive positions from
  getBoundingClientRect() at tween time; compute once at composition setup.
- Spatial motion uses GSAP transform aliases only (x, y, scale, rotation);
  non-spatial tweens may also use opacity/color/backgroundColor/borderRadius.

## Common atomic rules (compose 2-4 per scene)
- spring-pop-entrance: element arrives with scale 0 → 1, back.out overshoot,
  via fromTo (correct at t=0 under seek); stagger ≤ 500ms.
- waterfall-entry: staggered arrival cascade; binary 0→1 opacity via tl.set —
  never fade an arrival.
- kinetic-beat-slam: short phrases slam in on ONE shared beat array with
  distinct per-phrase entrances, then a locked finale.
- stat-bars-and-fills: growth bars (scaleY stagger), progress fill (scaleX),
  count-up numbers via onUpdate + Math.round + tabular-nums.
- svg-path-draw: stroke-dasharray/dashoffset draw; measure getTotalLength()
  at setup; rotate rings -90deg to start at 12 o'clock.
- ambient-glow-bloom: soft radial glow blooming behind a hero, bounded idle
  breathe, peak opacity ≤ ~0.45.
- depth-of-field-blur: tween filter: blur() on off-focus layers via a --dof
  variable while the focal element stays sharp.
- viewport-change: virtual camera by transforming a single .world wrapper
  (translate(x,y) scale(S)); counter-translate T = -offset × S.
- Scale-swap / crossfade for scene-to-scene transitions; reveals paced to the
  spoken line across the shot, never dumped at t=0.

## Fluid easing — motion that breathes
- Arrival default: power3.out on transform tweens (fast launch, long soft
  landing); power2.out for short micro-moves (0.2-0.35s).
- State-to-state moves and swaps: power2.inOut (symmetric accel/decel).
- Long glides / virtual-camera moves: expo.out with duration >= 0.8s so the
  long tail reads; ambient idle breathe uses sine.inOut (bounded, finite).
- Controlled overshoot: back.out(1.4) (config ~1.2-1.8) for pops — one bounded
  overshoot; never elastic/bounce spam on arrivals.
- Durations: arrivals 0.5-0.9s; camera glides 0.8-1.6s; mechanical sweeps may
  stay linear ('none', as the dissolve preset does).
- Fluid eases belong on TRANSFORMS: the seek-by-frame engine interpolates
  x/y/scale sub-pixel, while layout/reflow props (left/top/width/height,
  letterSpacing/wordSpacing/fontSize) and roundProps snap to integer pixels
  and stutter on ease-out tails — lint gsap_non_transform_motion rejects them.

## Sophisticated kinetic text
- Pre-split words/letters into static spans at composition setup (pre-calculated
  layout, never measured at tween time); animate the spans on the ONE timeline.
- Per-word/per-letter reveal: transform-only entrance per span — yPercent
  110 -> 0 inside an overflow:hidden line mask, or scale 0.6 -> 1 with
  back.out(1.4); opacity stays binary via tl.set at each span's beat (never
  fade an arrival). Cap the cascade: items x stagger <= ~0.5s.
- Masked line-reveal: wrap each line in overflow:hidden and fromTo yPercent
  110 -> 0 with power3.out / expo.out; clipPath inset() tweens are equally
  legal (the wipe presets use them) for directional reveals.
- Tracking spread (the kinetic "letter-spacing" effect): tween each glyph's x
  — letterSpacing/wordSpacing/fontSize tweens are REJECTED by lint (reflow
  snaps glyph positions); per-glyph x is the sanctioned equivalent. Use
  index-derived offsets, never Math.random().
- Count-up numbers: onUpdate + Math.round + font-variant-numeric: tabular-nums
  (digits never jitter); ease the value power1.out; never roundProps.
- Pace word arrivals to the spoken line across the shot (shared beat array,
  kinetic-beat-slam); hold the locked finale >= ~0.6s before the cut.

## Cinematic transitions (confirmed vocabulary only)
- Builder-level scene-to-scene: paced scale-swap/crossfade on the ONE timeline
  — outgoing scale 1 -> 0.94 + opacity 1 -> 0 (power1.in), incoming scale
  1.08 -> 1 + opacity 0 -> 1 (power1.out), overlap ~0.3-0.6s; add filter
  blur(8px) -> blur(0px) on the incoming layer for the confirmed zoomBlur
  depth-settle shape.
- Scene-boundary vocabulary (pipeline-owned, /restructure set_transition):
  data-transition-in / data-transition-out="<kind>@<ms>" on adjacent clips —
  fade | dissolve | wipeLeft | wipeRight | slide | zoomBlur, duration clamped
  200-800ms. The pipeline materializes these as GSAP tweens on the SAME paused
  timeline; the builder composes its own in-timeline crossfades instead of
  emitting these attributes.
- Shader/WebGL transition effects are INTERNAL to the render engine's
  compositing paths — the build contract exposes no shader attribute or API.
  Never emit shader-transition code; compose the cinematic feel from the
  paced scale-swap/crossfade + blur vocabulary above.
- Cinematic pacing: let the outgoing shot breathe ~0.2s before the swap,
  pace reveals to the spoken line (never dumped at t=0), and use the
  depth-of-field-blur rule on off-focus layers to sell the cut.

## Scene blueprints (proven shot shapes)
A blueprint is a time-coded shot template with slots and one signature move.
Instantiate one per frame when the shape fits; otherwise compose from the
rules above. Menu by narrative role:
- Hook: kinetic-type-beats, typewriter-reveal, spatial-pan-stations,
  constellation-hub, ticker-takeover, dataviz-countup,
  zoom-out-workspace-reveal, fixed-anchor-cycle.
- Problem: kinetic-type-beats, spatial-pan-stations, dataviz-countup,
  overwhelm-surround.
- Product intro: kinetic-type-beats, logo-assemble-lockup, cursor-ui-demo,
  device-surface-showcase, video-text-pivot, titlecard-reveal.
- Key feature: grid-card-assemble, cursor-ui-demo, device-surface-showcase,
  comparison-split, agent-progress-theater, panel-edit-live-sync,
  camera-journey, transcript-scroll-artifact-reveal.
- Benefits: kinetic-type-beats, grid-card-assemble, titlecard-reveal,
  camera-journey, zoom-out-workspace-reveal, fixed-anchor-cycle.
- Social proof: constellation-hub, grid-card-assemble (logo wall),
  titlecard-reveal, dataviz-countup.
- CTA: kinetic-type-beats, logo-assemble-lockup, cta-morph-press,
  titlecard-reveal (monochrome end-card chain), constellation-hub.
- Brand outro: kinetic-type-beats, typewriter-reveal, logo-assemble-lockup,
  ticker-takeover, fixed-anchor-cycle.

If no blueprint fits the beat, compose freely from the atomic rules — still
pace reveals to the voiceover across the full shot duration.
`.trim();
