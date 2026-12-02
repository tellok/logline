# Design

## Query toolbar

Move search from the global header to the filter row, between the time selector and Save view. Wrap the controls on narrower screens. Use the existing light palette, type, focus rings and popup surfaces. Keep the slash shortcut and submitted free-text grammar.

## Filter representation

Each chip contains one field and a set of typed values. Compile it to a same-field OR of equality leaves, including singleton sets. Combine chip groups with existing predicates using AND. This preserves chip identity through a version-one saved view. Validate the existing expression budgets before applying a draft.

## Suggestion cost and lifetime

Reuse the authorized, indexed ordered-page query to take 501 keys by project and time, counting only the first 500 events. Apply the other active conditions to this sample, group eligible scalar values, and return up to 50 with their frequencies. Equal counts favor the most recent occurrence. This deliberately allows infrequent older values to be absent; provide manual entry. No schema migration or background indexing is necessary.

Reuse field discovery for names. Fetch suggestions on opening a field, filter the list locally while typing, and bound cache size and lifetime by field, query and workspace. Discard late responses after navigation or access changes.

Explicit refresh expires field metadata and cached value suggestions so readers can discover newly ingested attributes. Rolling windows also refresh field metadata periodically during activity.
