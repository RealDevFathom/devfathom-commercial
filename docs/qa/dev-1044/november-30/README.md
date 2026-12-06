# DEV-1044 follow-up QA

The app and database used only disposable synthetic records. The all-branches benchmark included 26,000 distinct products with positive stock and posted inventory value across three admitted branches. The selected working branch had four stocked products, so the timing covers valuation across the whole business and the normal branch-level Inventory UI. It does not measure rendering 26,000 operational rows in one branch.

Five sequential warm, authenticated requests on local Next dev and PostgreSQL 16.16, excluding one warm-up per route.

| Measurement                                                              |   Median |          Range |
| ------------------------------------------------------------------------ | -------: | -------------: |
| Stock valuation endpoint, including licence, role, branch and audit work | 1,164 ms | 1,113–1,190 ms |
| Inventory HTML first contains the operational stock summary              |   912 ms |     874–973 ms |
| Inventory HTML first contains the 26,000-product value card              | 1,587 ms | 1,438–1,707 ms |
| Operational HTML arrives ahead of the value card on the same request     |   714 ms |     478–786 ms |

To verify streaming and geometry in Chromium, we briefly delayed the journal read with a table lock in the disposable database. The branch selector and stock table rendered while the value card showed its skeleton. The same request finished after the lock was released. In the stocked case, the main value card measured the same before and after loading at all four widths.

| Width   | Skeleton and loaded card |
| ------- | -----------------------: |
| 375 px  |                990.45 px |
| 768 px  |                690.89 px |
| 1024 px |                512.52 px |
| 1440 px |                423.33 px |

The Inventory matrix covered 375, 768, 1024, and 1440 px, light and dark, with normal and reduced motion. All 16 combinations fit without horizontal overflow or browser errors. Targeted axe found no violations on the value panel at 375 px dark. Keyboard checks covered Branch, Apply, Escape, and the value table disclosure. The empty branch showed zero products. The storekeeper received quantities only. The Finance link opened the selected branch and matched its posted cost. No destructive controls changed.

- [Loading state at 375 px](stock-summary-loading-375.jpg)
- [Mobile light](after-375-light.jpg) and [mobile dark](after-375-dark.jpg)
- [Desktop light](after-1440-light.jpg) and [desktop dark](after-1440-dark.jpg)
- [Full mobile value card](summary-375-dark.jpg)
- [Quantities-only view](staff-375-light.jpg)
- [Same-instant Finance report](finance-link-375-light.jpg)
- [Initial PR captures](../README.md)
