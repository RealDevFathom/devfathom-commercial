import type { DemoVertical } from '@/lib/demo/public-demos';

// The two elevations share a baseline. Drawing in local coordinates keeps the
// doors, glazing and signs aligned as the façades change between workspaces.
const paper = 'var(--surface-card)';
const shade = 'var(--surface-fog)';
const ink = 'var(--text-strong)';
const coral = 'var(--accent-brand)';

function Windows({
  count,
  y,
  height,
  spacing,
}: {
  count: number;
  y: number;
  height: number;
  spacing: number;
}) {
  return Array.from({ length: count }, (_, i) => (
    <g key={i} transform={`translate(${i * spacing + 5} ${y})`}>
      <rect width={spacing - 10} height={height} fill={ink} />
      <path d={`M3 ${height - 3}V3H${spacing - 13}`} stroke={paper} strokeWidth="1" />
      <path d={`M-1 ${height + 2}h${spacing - 8}`} />
    </g>
  ));
}

function Awning() {
  return (
    <g transform="translate(-7 -39)">
      {Array.from({ length: 11 }, (_, i) => (
        <g key={i} transform={`translate(${i * 8} 0)`} fill={i % 2 ? paper : coral}>
          <path d="M0 0l10 -12h8L8 0v3a4 4 0 0 1-8 0Z" />
          <path d="M0 0h8" />
        </g>
      ))}
    </g>
  );
}

function Planter({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <path d="M-6 -8h12l-2 8h-8Z" fill={paper} />
      <path d="M0 -9c-10 0 -5 -23 0 -23s10 23 0 23Z" fill={ink} />
      <path d="M0 -9v-12m0 5 3-3" stroke={paper} />
    </g>
  );
}

export function Storefront({ vertical }: { vertical: DemoVertical }) {
  const height = { agency: 76, restaurant: 60, pharmacy: 66, hotel: 96, university: 67 }[vertical];
  return (
    <svg
      aria-hidden
      viewBox="0 -20 200 184"
      fill={paper}
      stroke={ink}
      strokeWidth="1.5"
      strokeLinejoin="round"
      strokeLinecap="round"
      className="mx-auto w-full max-w-52"
    >
      <path fill={shade} stroke="none" d="m5 114 87-29 105 38-83 34Z" />
      <path d="m7 122 87 31m34 4 61-22" stroke="var(--border-strong)" />
      <g transform="matrix(1 .35 0 1 24 112.5)">
        <rect y={-height} width="90" height={height} />
        <path d="M0 -4h90" />
        {vertical === 'university' && (
          <>
            <path d="M0 -61h90v52H0Z" fill={shade} />
            <path d="M36 -9v-27a9 9 0 0 1 18 0v27Z" fill={ink} />
            <path d="M37 -35h16m-8 0v25" stroke={paper} />
            {[10, 31, 59, 80].map((x) => (
              <g key={x} transform={`translate(${x} 0)`}>
                <path d="M-4 -57h8v44h-8Z" />
                <path d="M-7 -61H7v4H-7Zm0 48H7v4H-7Z" />
              </g>
            ))}
            <path d="M0 -9h90M21 -9h48v4H21Zm-4 4h56v5H17Z" />
          </>
        )}
        {vertical === 'agency' && (
          <>
            <path d="M6 -70h78v29H6Z" fill={shade} />
            {[19, 32, 45, 58, 71].map((x) => (
              <path key={x} d={`M${x} -70v29`} />
            ))}
            <path d="M6 -61h78M6 -34h24V0H6Z" fill={ink} />
            <path d="M18 -33V0m-4-18v5" stroke={paper} />
            <path d="M38 -34h46v24H38Z" fill={coral} />
            <path
              d="M46 -27h12m-12 5h17m-17 5h10m15-10 6 5-6 5"
              stroke="var(--text-on-accent)"
              strokeWidth="2"
            />
          </>
        )}
        {vertical === 'restaurant' && (
          <>
            <path d="M6 -35h24V0H6Zm30 0h48v26H36Z" fill={ink} />
            <path d="M11 -12v-5m42-14v21m15-21v21" stroke={paper} />
            <Awning />
            <path d="M5 -55h80" />
          </>
        )}
        {vertical === 'pharmacy' && (
          <>
            <path d="M5 -42h30v42H5Zm35 0h45v32H40Z" fill={shade} />
            <path d="M20 -42V0m-4-23v6m8-6v6m16-15h45M40 -21h45M5 -32h30" />
            {[43, 57, 71].map((x) => (
              <rect key={x} x={x} y={-29} width="10" height="8" fill={coral} />
            ))}
            <path d="M5 -60h80v13H5Z" fill={ink} />
            <path d="M12 -54h34m6 0h8" stroke={paper} strokeWidth="2" />
          </>
        )}
        {vertical === 'hotel' && (
          <>
            {[-89, -68, -47].map((y) => (
              <Windows key={y} y={y} count={5} spacing={18} height={13} />
            ))}
            <path d="M6 -25h15v17H6Zm63 0h15v17H69Zm-38 0h28V0H31Z" fill={ink} />
            <path d="M45 -24v23" stroke={paper} />
            <path d="M26 -28h38l-13 10H13Z" fill={coral} />
            <path d="M13 -18h38v5H13Zm38 0 13-10v5L51 -13Z" fill={coral} />
          </>
        )}
      </g>
      <g transform="matrix(1 -.35 0 1 114 144)">
        <rect y={-height} width="60" height={height} fill={shade} />
        <path d="M0 -4h60" />
        {vertical === 'hotel' ? (
          [-89, -68, -47, -26].map((y) => (
            <Windows key={y} y={y} count={3} spacing={20} height={13} />
          ))
        ) : vertical === 'pharmacy' ? (
          <>
            <path d="M22 -53h16v13h13v16H38v13H22v-13H9v-16h13Z" fill={coral} />
          </>
        ) : (
          <>
            <Windows y={-height + 9} count={3} spacing={20} height={height - 23} />
            {vertical === 'restaurant' && <path d="M0 -33h60" stroke={paper} />}
          </>
        )}
      </g>
      <g transform={`translate(0 ${-height})`}>
        <path d="M24 112.5 84 91.5 174 123 114 144Z" />
        <path d="M36 112.5 84 96 162 123 114 140Z" fill={shade} />
        {vertical === 'university' && (
          <>
            <path d="M69 96.75 129 75.75 174 123 114 144Z" fill={coral} />
            <g transform="matrix(1 .35 0 1 24 112.5)">
              <path d="M0 0 45 -31.5 90 0Z" />
              <path d="M14 -4 45 -25 76 -4Z" fill={shade} />
              <circle cx="45" cy="-13" r="8" />
              <path d="M45 -18v5l4 2" fill="none" />
            </g>
          </>
        )}
        {vertical === 'agency' &&
          [0, 1, 2].map((i) => (
            <g key={i} transform={`translate(${i * 22} ${i * 7.7})`}>
              <path d="M50 113 84 101V86L50 98Z" fill={ink} />
              <path d="M50 98 84 86 103 108 69 120Z" />
              <path d="M50 98v15l19 7Z" fill={coral} />
            </g>
          ))}
        {vertical === 'hotel' && (
          <>
            <path d="M114 132V83" />
            <path d="m114 83 29 10-8 5 8 11-29-10Z" fill={coral} />
          </>
        )}
        {vertical === 'restaurant' && (
          <>
            <path d="M69 100v14l12 4v-14Z" />
            <path d="M81 118l11-4v-14l-11 4Z" fill={shade} />
            <path d="M69 100l11-4 12 4-11 4Z" fill={ink} />
            <path d="M78 88c-7-6 6-10 0-16m8 19c-7-6 6-10 0-16" fill="none" />
          </>
        )}
      </g>
      <Planter x={17} y={116} />
      <Planter x={181} y={126} />
      {vertical === 'restaurant' && (
        <g transform="translate(77 137)">
          <path d="M-9 -13 -12 0m21-13 3 13" />
          <ellipse cy="-14" rx="18" ry="6" />
          <path d="M0 -14v-29" />
          <path d="M-23 -33 0-45l23 12q-23 10-46 0Z" fill={coral} />
          <path d="M-8 -29 0-45l8 16" />
        </g>
      )}
    </svg>
  );
}
