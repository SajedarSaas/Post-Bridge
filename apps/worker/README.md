# Publishing worker

Background jobs for scheduled publishing, provider retries, token refresh, and delivery status updates.

The worker must be idempotent: retrying a job must not duplicate a successfully published destination.
