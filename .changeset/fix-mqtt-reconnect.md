---
'homebridge-hatch-baby-rest': patch
---

Fix plugin becoming unresponsive until restart: recover from failed AWS IoT credential refreshes with retry/backoff instead of silently stopping, replace the MQTT client after 2 minutes offline, and time-box device shadow registration so a dead client can no longer block the update queue forever
