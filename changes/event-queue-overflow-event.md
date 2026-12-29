**behaviour change** server: an EventQueueOverflowEventType event does not go through the where clause of the
item (Part 4 7.22.3), so a client that selects its own event types also receives it. (#0000)
