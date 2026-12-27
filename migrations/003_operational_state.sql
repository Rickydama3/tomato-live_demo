CREATE TABLE rate_limit_buckets (
  client_key text NOT NULL,
  window_id bigint NOT NULL,
  request_count integer NOT NULL CHECK (request_count > 0),
  PRIMARY KEY (client_key, window_id)
);
CREATE INDEX rate_limit_window_idx ON rate_limit_buckets(window_id);
