CREATE UNIQUE INDEX cashout_announcements_source_reference_key
  ON cashout_announcements(integration_id, channel_id, source, reference);
