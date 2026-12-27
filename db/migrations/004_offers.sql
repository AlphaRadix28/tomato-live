CREATE TABLE offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders ON DELETE CASCADE,
  rider_id uuid NOT NULL,
  slot_no smallint NOT NULL,
  FOREIGN KEY (rider_id,slot_no) REFERENCES rider_slots,
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN
    ('PENDING','ASSIGNED','EXPIRED','REVOKED','COMPLETED','CANCELLED_AFTER_ACCEPT')),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT statement_timestamp()+interval '30 seconds',
  accepted_at timestamptz,
  closed_at timestamptz,
  CHECK (expires_at = created_at + interval '30 seconds'),
  CHECK (accepted_at IS NULL OR (accepted_at >= created_at AND accepted_at < expires_at)),
  CHECK ((accepted_at IS NOT NULL) = (state IN ('ASSIGNED','COMPLETED','CANCELLED_AFTER_ACCEPT'))),
  CHECK ((closed_at IS NULL) = (state IN ('PENDING','ASSIGNED')))
);

CREATE UNIQUE INDEX one_current_offer ON offers(order_id) WHERE state IN ('PENDING','ASSIGNED');
CREATE UNIQUE INDEX one_winner_ever ON offers(order_id) WHERE accepted_at IS NOT NULL;
CREATE UNIQUE INDEX one_claim_per_slot ON offers(rider_id,slot_no) WHERE state IN ('PENDING','ASSIGNED');
CREATE INDEX open_offers ON offers(rider_id,expires_at) WHERE state='PENDING';
CREATE INDEX offer_history ON offers(order_id,created_at);
