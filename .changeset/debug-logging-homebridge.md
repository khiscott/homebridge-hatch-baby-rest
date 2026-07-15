---
'homebridge-hatch-baby-rest': patch
---

Route debug logging through homebridge's log.debug so the -D flag (including the child bridge Debug Mode toggle) controls it. Previously logDebug required an enableDebug() call that nothing made, so debug messages were never emitted
