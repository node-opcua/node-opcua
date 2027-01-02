**behaviour change** pseudo-session: when a BrowseNext fails, `browseAll` gives its Bad status with the references received.
The status stayed Good, so a cut list looked complete. The Uncertain status of a later page is also given. When the server has
no continuation point for only some of the nodes, `browseAll` browses these nodes again. It threw a `TypeError`. (#2103)
