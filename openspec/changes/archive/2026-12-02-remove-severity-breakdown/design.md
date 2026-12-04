## Context

The summary row currently has two panels. The Log volume panel owns the total, plot, axis and time selection. The By severity panel consumes the same series response.

## Decisions

Remove the second panel and its dedicated rendering and layout rules. Let Log volume occupy the summary row at every breakpoint. The chart still uses the series grouped by level for the colored bars, bucket details and event total. Existing level filters and aggregate queries use that same severity dimension independently of the removed panel.

## Verification

Check the width and event total on desktop and narrow screens. Filter by level and brush a time range to exercise the chart and the results together. Rebuild the interactive preview from the updated interface.
