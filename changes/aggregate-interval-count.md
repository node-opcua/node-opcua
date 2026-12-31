**behaviour change** aggregates: a HistoryRead with ReadProcessedDetails accepts at most 100000 intervals,
all its nodes together, and answers `BadTooManyOperations` above. An interval that is a fraction of a
millisecond now gives the exact number of values. (#2079)
