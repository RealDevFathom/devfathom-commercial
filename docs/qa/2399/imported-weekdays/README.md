# Imported sales and refunds by weekday

These phone, tablet and desktop captures show the Reports component with a synthetic Abuzar summary. They compare `3854faa71` with `fe27a3214`. The later server-side file indexing change left the component and its inputs unchanged.

Daily sales and refunds and the refund rate were already available. The third chart groups the same dates by weekday. Select a weekday to see the individual days and their refund amounts. These figures stay separate from live trading.

| Width  | Theme | Before                              | After                                |
| ------ | ----- | ----------------------------------- | ------------------------------------ |
| 375px  | Light | [Two charts](before-375-light.png)  | [Three charts](after-375-light.png)  |
| 375px  | Dark  | [Two charts](before-375-dark.png)   | [Three charts](after-375-dark.png)   |
| 768px  | Light | [Two charts](before-768-light.png)  | [Three charts](after-768-light.png)  |
| 768px  | Dark  | [Two charts](before-768-dark.png)   | [Three charts](after-768-dark.png)   |
| 1024px | Light | [Two charts](before-1024-light.png) | [Three charts](after-1024-light.png) |
| 1024px | Dark  | [Two charts](before-1024-dark.png)  | [Three charts](after-1024-dark.png)  |
| 1440px | Light | [Two charts](before-1440-light.png) | [Three charts](after-1440-light.png) |
| 1440px | Dark  | [Two charts](before-1440-dark.png)  | [Three charts](after-1440-dark.png)  |

The [Tuesday detail](tuesday.png) shows 10 and 17 November 2026. Their sales total PKR 6,800 and refunds total PKR 138. The source covers 1 January 2025 through 30 November 2026. The selected period is 9 through 22 November 2026.

Chromium exercised the four widths, both themes and both motion settings. The reduced-motion captures above represent each width and theme. The checks covered keyboard selection, the seven sales and refund pairs, Tuesday drilldown, focus after Escape, loading, empty and error states. One Excel download on the 375px light view matched all seven rows.

The browser checks used local fonts, the real React components and synthetic query responses. They omit the authenticated app shell. Separate PostgreSQL tests exercise the underlying calculations, date ranges and branch and organization boundaries.
