client: a second connection loss while a subscription is created again no longer leaves monitored items
without values. The next repair creates the subscription and all its items again, and a warning reports
the interrupted attempt. (#2024, #2025)
