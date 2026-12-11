---
name: usage
description: How to read, write, and back up data in this mstack service.
---

# Service usage

1. Call `notes_list` before creating duplicates.
2. Call `note_create` to store a note and emit a `service.note.created` pub/sub event.
3. Call `backup_snapshot` before risky bulk changes to save a `VACUUM INTO` copy.
