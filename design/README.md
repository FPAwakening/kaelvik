# Design

`prototype/index.html` is a static, dependency-free page for settling the visual
direction (themes, hero card, permission prompt, logo and name candidates). It is
a throwaway: the real interface will be built in `apps/desktop`, so the prototype
is excluded from linting. Open the file directly in a browser; `?view=home|session`
and `?mode=dark|light`, `accent=ink|vermilion|violet|sakura|jade|amber`, `hero=plain|follow|<accent>` and `art=geo|sentinel|strategist|fox|none` select what is shown.
