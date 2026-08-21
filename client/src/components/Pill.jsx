import { apiAsset } from '../api.js';
/*
 * What the tablet looks like.
 *
 * Two kinds of image, and they are not equals:
 *
 *   A photograph the patient took is certainly of their own medicine. It is
 *   shown plainly, with nothing hedging it.
 *
 *   A drawing from the AI's description is a guess about the most common form
 *   of that medicine. It is drawn deliberately flat and simple — obviously an
 *   illustration, never mistakable for a photograph of the packet in somebody's
 *   hand — and it carries a caption saying so. A convincing fake photograph
 *   would be an instruction to look for a tablet that might not be theirs, read
 *   by the one person who cannot check the name to find out.
 *
 * The point of either is the same: somebody who cannot read "Metformin" can
 * still tell a white oval from a yellow capsule.
 */

const FILL = {
  white: '#f8fafc',
  'off-white': '#f4f1ea',
  yellow: '#fde68a',
  orange: '#fdba74',
  red: '#fca5a5',
  pink: '#f9a8d4',
  purple: '#d8b4fe',
  blue: '#93c5fd',
  green: '#a7f3d0',
  brown: '#d6bfa8',
  grey: '#e2e8f0',
  black: '#94a3b8',
  clear: '#eef2f7',
};

const EDGE = '#475569';

/** The tablet itself, drawn to the shape the model described. */
function Shape({ appearance, size }) {
  const { shape, colour, secondColour, scored } = appearance;
  const fill = FILL[colour] ?? FILL.white;
  const fill2 = secondColour ? (FILL[secondColour] ?? fill) : null;
  const c = size / 2;

  const common = { stroke: EDGE, strokeWidth: size * 0.035 };

  if (shape === 'capsule') {
    // Two halves, because that is how a capsule is told apart from a tablet.
    const w = size * 0.82;
    const h = size * 0.42;
    const x = c - w / 2;
    const y = c - h / 2;
    const r = h / 2;
    return (
      <>
        <path
          d={`M${x + r} ${y} H${c} V${y + h} H${x + r} A${r} ${r} 0 0 1 ${x + r} ${y}`}
          fill={fill} {...common}
        />
        <path
          d={`M${c} ${y} H${x + w - r} A${r} ${r} 0 0 1 ${x + w - r} ${y + h} H${c} Z`}
          fill={fill2 ?? fill} {...common}
        />
      </>
    );
  }

  if (shape === 'oval' || shape === 'oblong') {
    return (
      <>
        <rect
          x={c - size * 0.4} y={c - size * 0.22}
          width={size * 0.8} height={size * 0.44}
          rx={shape === 'oval' ? size * 0.22 : size * 0.08}
          fill={fill} {...common}
        />
        {scored && <line x1={c} y1={c - size * 0.18} x2={c} y2={c + size * 0.18} {...common} />}
      </>
    );
  }

  if (shape === 'square') {
    return (
      <>
        <rect
          x={c - size * 0.3} y={c - size * 0.3} width={size * 0.6} height={size * 0.6}
          rx={size * 0.06} fill={fill} {...common}
        />
        {scored && <line x1={c} y1={c - size * 0.24} x2={c} y2={c + size * 0.24} {...common} />}
      </>
    );
  }

  if (shape === 'triangle') {
    return (
      <path
        d={`M${c} ${c - size * 0.32} L${c + size * 0.3} ${c + size * 0.24} L${c - size * 0.3} ${c + size * 0.24} Z`}
        fill={fill} {...common} strokeLinejoin="round"
      />
    );
  }

  if (shape === 'drop') {
    return (
      <path
        d={`M${c} ${c - size * 0.32} C${c + size * 0.3} ${c} ${c + size * 0.22} ${c + size * 0.3} ${c} ${c + size * 0.3}
            C${c - size * 0.22} ${c + size * 0.3} ${c - size * 0.3} ${c} ${c} ${c - size * 0.32} Z`}
        fill={fill} {...common} strokeLinejoin="round"
      />
    );
  }

  // Round, and anything the model could not place.
  return (
    <>
      <circle cx={c} cy={c} r={size * 0.3} fill={fill} {...common} />
      {scored && <line x1={c} y1={c - size * 0.26} x2={c} y2={c + size * 0.26} {...common} />}
    </>
  );
}

/**
 * The picture for a medicine, at whatever size the screen has room for.
 *
 * `photoToken` wins over `appearance` every time — see the note at the top.
 */
export function PillImage({ medicine, size = 56, showCaption = false }) {
  const { photoToken, appearance, name } = medicine ?? {};

  if (photoToken) {
    return (
      <div className="pill-image is-photo" style={{ width: size, height: size }}>
        <img src={apiAsset(`/api/photo/${photoToken}`)} alt={`Photo of ${name}`} loading="lazy" />
      </div>
    );
  }

  if (!appearance) {
    return (
      <div className="pill-image is-empty" style={{ width: size, height: size }} aria-hidden="true">
        <svg viewBox="0 0 24 24" width={size * 0.45} height={size * 0.45} fill="none"
          stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
          <rect x="2.5" y="8.5" width="19" height="10" rx="5" transform="rotate(-45 12 12)" />
          <path d="M12 7.8 16.2 12" />
        </svg>
      </div>
    );
  }

  return (
    <div className="pill-drawing-wrap">
      <div
        className={`pill-image is-drawing conf-${appearance.confidence}`}
        style={{ width: size, height: size }}
      >
        <svg viewBox={`0 0 ${size} ${size}`} width={size} height={size} role="img"
          aria-label={appearance.simple || `Drawing of ${name}`}>
          <Shape appearance={appearance} size={size} />
        </svg>
      </div>
      {showCaption && (
        <span className="pill-caption">Drawing</span>
      )}
    </div>
  );
}

/** The full explanation, for a screen with room to say it properly. */
export function PillAppearance({ medicine, size = 72 }) {
  const { photoToken, appearance } = medicine ?? {};
  if (!photoToken && !appearance) return null;

  return (
    <div className="pill-appearance">
      <PillImage medicine={medicine} size={size} />
      <div>
        {photoToken ? (
          <p className="muted">Your own photo of this medicine.</p>
        ) : (
          <>
            <p className="pill-simple">{appearance.simple}</p>
            {/*
              * Said plainly, and not only when the model is unsure. Somebody
              * who trusts a drawing they saw once will not remember which
              * ones came with a warning.
              */}
            <p className="hint">{appearance.caveat}</p>
            {appearance.confidence !== 'high' && (
              <p className="hint">
                Tablets from different makers can look different — take a photo of
                yours to be certain.
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
