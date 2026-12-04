# Design

## Context

The five reported timestamps, levels and services identify demo events with populated messages. The desktop preview loads the fragment in quirks mode. Its browser resets the table's inherited foreground to the dark host document's white text, even though the explorer supplies a white results panel. Level badges, timestamps and service tags already specify their own foreground colors. A check of DOM text alone cannot detect the invisible message glyphs.

## Decisions

- Set the foreground on the results table itself, where quirks mode resets the inherited color. Let ordinary cells inherit it and preserve the dedicated colors for badges and secondary text. Keep the existing table and phone layouts and the full message in event details.
- Build the embedded demo from the same row renderer and styles used on the server.
- Compare message pixels with text hidden in the dark, quirks-mode guest as well as the standalone server page. Exercise scrolling at the reported width and also check the compact phone layout.

## Regression check

Load the preview fragment as its own document with no doctype and a dark host color scheme. Confirm `document.compatMode` is `BackCompat`. A standards-mode iframe does not reproduce this bug. Scroll to the first event at 711 CSS pixels wide and compare the painted Message cell with the same text temporarily hidden. The visible capture must contain dark glyphs on the white row. Check the full value in event details and repeat at phone width.
