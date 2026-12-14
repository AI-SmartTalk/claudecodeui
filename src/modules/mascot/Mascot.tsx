import { useEffect, useRef } from 'react';

import type { MascotMood } from '@/shared/types';
import {
  MOOD_MOTION,
  MOOD_SHAPES,
  SHAPE_POINTS,
  buildBlobPath,
  easeInOut,
  mixShapes,
} from '@/modules/mascot/utils/mascotShapes';
import type { MascotPoint } from '@/modules/mascot/utils/mascotShapes';

type MascotProps = {
  mood: MascotMood;
  /** Rendered width and height in pixels. */
  size?: number;
  className?: string;
};

/** The viewBox is 100×100; the blob is centred a little low so its bounce has room above it. */
const CENTER_X = 50;
const CENTER_Y = 54;
const BLOB_RADIUS = 36;
/** How long a shape takes to turn into the next one. */
const MORPH_DURATION_MS = 650;
/** How far (viewBox units) the eyes may slide toward the pointer. */
const EYE_TRAVEL = 4.5;
const EYE_SPACING = 11;
const EYE_HEIGHT = -4;
const BLINK_DURATION_MS = 160;
/** Length of the little hop the mascot makes for each typed character, and how long the excitement lingers after the last one. */
const KEYSTROKE_HOP_MS = 200;
const KEYSTROKE_EXCITEMENT_MS = 700;
/** Height of the per-keystroke hop (viewBox units) and extra wobble while the user is typing. */
const KEYSTROKE_HOP_HEIGHT = 7;
const KEYSTROKE_WOBBLE_BOOST = 0.05;

/** True when the event comes from something the user types into (input, textarea, contenteditable). */
function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement) return true;
  if (!(target instanceof HTMLInputElement)) return false;
  return !['checkbox', 'radio', 'button', 'submit', 'range', 'file', 'color'].includes(target.type);
}

/** Mouth outline per mood, relative to the face centre (the talking mouth is animated on top of this). */
const MOUTHS: Record<MascotMood, string> = {
  idle: 'M-6,0 Q0,5 6,0',
  talking: 'M-5,0 Q0,6 5,0 Q0,2 -5,0Z',
  working: 'M-5,1 L5,1',
  worried: 'M-6,3 Q-3,-1 0,2 T6,2',
  success: 'M-8,-1 Q0,10 8,-1',
  sleepy: 'M-3,1 Q0,2.5 3,1',
};

/** How far (viewBox units) the face sits below the blob's centre: a flat puddle or cloud needs it lower than a tall drop. */
const FACE_OFFSET_Y: Record<MascotMood, number> = {
  idle: 2,
  talking: 0,
  working: 0,
  worried: 9,
  success: 2,
  sleepy: 3,
};

/** Eye tilt (degrees, mirrored on the right eye) and openness per mood. */
const EYE_STYLE: Record<MascotMood, { tilt: number; open: number }> = {
  idle: { tilt: 0, open: 1 },
  talking: { tilt: 0, open: 1 },
  working: { tilt: 6, open: 0.8 },
  worried: { tilt: -14, open: 1.1 },
  success: { tilt: 0, open: 0.55 },
  sleepy: { tilt: 0, open: 0.18 },
};

/**
 * Used by the mascot module's dock, greeting bubble and chat panel: a blob whose
 * outline is rebuilt on every animation frame, morphing between shapes with the
 * mood, with eyes that blink and follow the pointer, and that hops and watches
 * the text for every character typed in any field. It is filled with the
 * theme's primary colour, so accent palettes recolour it. With reduced motion it
 * is drawn still: the mood still changes its shape, but nothing animates.
 */
export function Mascot({ mood, size = 96, className }: MascotProps) {
  const pathRef = useRef<SVGPathElement>(null);
  const faceRef = useRef<SVGGElement>(null);
  const leftEyeRef = useRef<SVGEllipseElement>(null);
  const rightEyeRef = useRef<SVGEllipseElement>(null);
  const mouthRef = useRef<SVGPathElement>(null);
  const moodRef = useRef<MascotMood>(mood);
  // The morph in progress: where it started, where it ends, and when. Mutated every frame, so it is a ref, not state.
  const morphRef = useRef<{ from: MascotPoint[]; to: MascotPoint[]; startedAt: number }>({
    from: SHAPE_POINTS[MOOD_SHAPES[mood]],
    to: SHAPE_POINTS[MOOD_SHAPES[mood]],
    startedAt: 0,
  });
  // The outline currently on screen, so a mood change mid-morph starts from what the user sees.
  const currentPointsRef = useRef<MascotPoint[]>(SHAPE_POINTS[MOOD_SHAPES[mood]]);
  // Pointer position in viewport coordinates; null until the pointer first moves.
  const pointerRef = useRef<{ x: number; y: number } | null>(null);
  const eyeOffsetRef = useRef({ x: 0, y: 0 });
  const blinkRef = useRef({ nextAt: 0, startedAt: -1 });
  // Last typed character anywhere in the app: when, and which side the mascot glances at (alternates so it looks alive).
  const keystrokeRef = useRef({ at: -Infinity, side: 1 });
  // Whether the user asked the system for less motion; read inside the frame loop.
  const reducedMotionRef = useRef(false);
  // Draws one frame on demand; set by the frame-loop effect, used when no loop runs (reduced motion).
  const repaintRef = useRef<(() => void) | null>(null);

  // Mood change: start morphing from the outline now on screen to the new mood's shape.
  useEffect(() => {
    moodRef.current = mood;
    morphRef.current = {
      from: currentPointsRef.current,
      to: SHAPE_POINTS[MOOD_SHAPES[mood]],
      startedAt: performance.now(),
    };
    mouthRef.current?.setAttribute('d', MOUTHS[mood]);
    // Reduced motion has no frame loop, so repaint once for the new mood.
    if (reducedMotionRef.current) repaintRef.current?.();
  }, [mood]);

  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    reducedMotionRef.current = query.matches;
    let frame = 0;

    const face = (now: number, seconds: number, lift: number, reduced: boolean, activeMood: MascotMood) => {
      const faceNode = faceRef.current;
      const leftEye = leftEyeRef.current;
      const rightEye = rightEyeRef.current;
      const mouth = mouthRef.current;
      const svg = pathRef.current?.ownerSVGElement;
      if (!faceNode || !leftEye || !rightEye || !mouth || !svg) return;

      // Eyes: slide toward the pointer, easing so they glide rather than snap.
      let targetX = 0;
      let targetY = 0;
      if (!reduced && pointerRef.current) {
        const box = svg.getBoundingClientRect();
        const dx = pointerRef.current.x - (box.left + box.width / 2);
        const dy = pointerRef.current.y - (box.top + box.height / 2);
        const distance = Math.hypot(dx, dy) || 1;
        const reach = Math.min(1, distance / 220);
        targetX = (dx / distance) * EYE_TRAVEL * reach;
        targetY = (dy / distance) * EYE_TRAVEL * reach;
      }
      // While the user types, the mascot watches the text: eyes glance down and to the side of the last keystroke.
      const sinceKey = now - keystrokeRef.current.at;
      if (!reduced && sinceKey < KEYSTROKE_EXCITEMENT_MS) {
        targetX = keystrokeRef.current.side * EYE_TRAVEL * 0.8;
        targetY = EYE_TRAVEL * 0.7;
      }
      const eyeOffset = eyeOffsetRef.current;
      eyeOffset.x += (targetX - eyeOffset.x) * 0.18;
      eyeOffset.y += (targetY - eyeOffset.y) * 0.18;
      faceNode.setAttribute('transform', `translate(${(CENTER_X + eyeOffset.x).toFixed(2)} ${(CENTER_Y + FACE_OFFSET_Y[activeMood] + eyeOffset.y + lift).toFixed(2)})`);

      // Blinks at random intervals; a closed-eye mood (sleepy) simply stays near shut.
      const blink = blinkRef.current;
      if (!reduced) {
        if (blink.nextAt === 0) blink.nextAt = now + 1500 + Math.random() * 3000;
        if (blink.startedAt < 0 && now >= blink.nextAt) blink.startedAt = now;
      }
      let blinkClosure = 0;
      if (blink.startedAt >= 0) {
        const phase = (now - blink.startedAt) / BLINK_DURATION_MS;
        if (phase >= 1) {
          blink.startedAt = -1;
          blink.nextAt = now + 2000 + Math.random() * 3500;
        } else {
          blinkClosure = Math.sin(phase * Math.PI);
        }
      }
      const style = EYE_STYLE[activeMood];
      const openness = Math.max(0.08, style.open * (1 - blinkClosure * 0.92));
      leftEye.setAttribute('transform', `translate(${-EYE_SPACING} ${EYE_HEIGHT}) rotate(${style.tilt}) scale(1 ${openness.toFixed(3)})`);
      rightEye.setAttribute('transform', `translate(${EYE_SPACING} ${EYE_HEIGHT}) rotate(${-style.tilt}) scale(1 ${openness.toFixed(3)})`);

      // The talking mouth opens and closes; the other moods keep their own fixed mouth.
      mouth.setAttribute('transform', `translate(0 ${(EYE_HEIGHT + 13).toFixed(2)}) scale(1 ${activeMood === 'talking' && !reduced ? (0.5 + Math.abs(Math.sin(seconds * 9)) * 1.1).toFixed(3) : 1})`);
    };

    const draw = (now: number) => {
      const path = pathRef.current;
      if (!path) return;
      const reduced = reducedMotionRef.current;
      const activeMood = moodRef.current;
      const baseMotion = reduced ? { wobble: 0, speed: 0, bounce: 0 } : MOOD_MOTION[activeMood];
      // Typing excitement fades out after the last keystroke; each keystroke also triggers a quick hop.
      const sinceKey = now - keystrokeRef.current.at;
      const excitement = reduced ? 0 : Math.max(0, 1 - sinceKey / KEYSTROKE_EXCITEMENT_MS);
      const hopProgress = reduced ? 1 : sinceKey / KEYSTROKE_HOP_MS;
      const hop = hopProgress < 1 ? Math.sin(hopProgress * Math.PI) * KEYSTROKE_HOP_HEIGHT : 0;
      const motion = excitement > 0
        ? { ...baseMotion, wobble: baseMotion.wobble + KEYSTROKE_WOBBLE_BOOST * excitement, speed: Math.max(baseMotion.speed, 6) }
        : baseMotion;
      const seconds = now / 1000;

      const morph = morphRef.current;
      const progress = reduced ? 1 : easeInOut((now - morph.startedAt) / MORPH_DURATION_MS);
      const points = mixShapes(morph.from, morph.to, progress);
      currentPointsRef.current = points;
      path.setAttribute('d', buildBlobPath(points, CENTER_X, CENTER_Y, BLOB_RADIUS, seconds, motion));

      const lift = -Math.abs(Math.sin(seconds * motion.speed * 0.5)) * motion.bounce * BLOB_RADIUS - hop;
      face(now, seconds, lift, reduced, activeMood);
    };


    const loop = (now: number) => {
      draw(now);
      frame = window.requestAnimationFrame(loop);
    };
    const start = () => {
      window.cancelAnimationFrame(frame);
      if (query.matches) {
        draw(performance.now());
      } else {
        frame = window.requestAnimationFrame(loop);
      }
    };
    const handleQueryChange = () => {
      reducedMotionRef.current = query.matches;
      start();
    };
    const handlePointerMove = (event: PointerEvent) => {
      pointerRef.current = { x: event.clientX, y: event.clientY };
    };

    const handleTyping = (event: Event) => {
      if (!isTypingTarget(event.target)) return;
      const keystroke = keystrokeRef.current;
      keystroke.at = performance.now();
      keystroke.side = -keystroke.side;
    };

    repaintRef.current = () => draw(performance.now());
    start();
    query.addEventListener('change', handleQueryChange);
    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    // Capture phase so a field that stops propagation still makes the mascot react.
    document.addEventListener('input', handleTyping, true);
    return () => {
      window.cancelAnimationFrame(frame);
      repaintRef.current = null;
      query.removeEventListener('change', handleQueryChange);
      window.removeEventListener('pointermove', handlePointerMove);
      document.removeEventListener('input', handleTyping, true);
    };
  }, []);

  return (
    <svg
      viewBox="0 0 100 100"
      width={size}
      height={size}
      className={className}
      aria-hidden="true"
      focusable="false"
      data-mood={mood}
    >
      <path ref={pathRef} fill="hsl(var(--primary))" d="" />
      <g ref={faceRef} fill="hsl(var(--primary-foreground))">
        <ellipse ref={leftEyeRef} rx="3.6" ry="4.6" />
        <ellipse ref={rightEyeRef} rx="3.6" ry="4.6" />
        <path ref={mouthRef} d={MOUTHS[mood]} stroke="hsl(var(--primary-foreground))" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" fill={mood === 'talking' ? 'hsl(var(--primary-foreground))' : 'none'} />
      </g>
    </svg>
  );
}
