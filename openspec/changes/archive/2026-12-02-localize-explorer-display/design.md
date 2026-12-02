## Design

Store language and time zone choices apart from credentials and query state, using a version-independent browser preference key. Keep automatic settings as choices so the browser can resolve them on future visits. Restrict interface translation to application messages and labels. Pass untrusted log and server data as literal values.

Share cached Intl formatters across event views. Convert from instants only at display time, and calculate local day boundaries using the selected zone. Keep brush geometry, request ranges, sorting, saved views and export payloads in their existing canonical formats. Update the visible presentation using the results already in memory.
