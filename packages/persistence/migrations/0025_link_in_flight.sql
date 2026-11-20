-- A request (payment link) is paid by one send at a time (P4 D8). The application serialises on the link row and
-- refuses a second quote's confirm while a transfer for the link is not `failed`; this index is the backstop if
-- that check is ever bypassed. Runs as the owner. A failed transfer frees the link to be paid again.
CREATE UNIQUE INDEX transfers_link_in_flight_idx ON transfers (link_id) WHERE link_id IS NOT NULL AND state <> 'failed';
