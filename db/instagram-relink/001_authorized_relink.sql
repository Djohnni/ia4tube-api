-- Install in a single transaction as ia4tube_social_owner after core schema 0008.
-- Optional extension, no trigger, no change to the core tables, constraints or grants.
CREATE SCHEMA ia4tube_instagram_relink AUTHORIZATION ia4tube_social_owner;
REVOKE ALL ON SCHEMA ia4tube_instagram_relink FROM PUBLIC;

CREATE FUNCTION ia4tube_instagram_relink.claim(
  destination uuid, actor uuid, new_connection uuid, authorization_id uuid, subject text
) RETURNS boolean
LANGUAGE plpgsql VOLATILE STRICT SECURITY DEFINER
SET search_path = pg_catalog
AS $claim$
DECLARE
  scope_before text := current_setting('ia4tube.company_id', true);
  prior ia4tube_social.social_meta_subject_mappings%ROWTYPE;
  account_key text;
  released integer;
BEGIN
  -- No account lookup API. Only a *live* OAuth activation in this very
  -- transaction may enter, before writing its granted scopes and audit.
  IF scope_before IS DISTINCT FROM destination::text OR
     subject !~ '^[0-9a-f]{64}$' OR NOT pg_try_advisory_xact_lock(
       hashtextextended(destination::text || ':instagram',0)) THEN
    RETURN false;
  END IF;
  SELECT a.external_id INTO account_key
  FROM ia4tube_social.social_connections c
  JOIN ia4tube_social.social_external_accounts a
    ON (a.company_id,a.connection_id,a.provider)=(c.company_id,c.id,c.provider)
  JOIN ia4tube_social.social_oauth_transactions o
    ON (o.company_id,o.connection_id,o.provider)=(c.company_id,c.id,c.provider)
  JOIN ia4tube_social.social_encrypted_credentials k
    ON (k.company_id,k.connection_id,k.provider,k.id)=(c.company_id,c.id,c.provider,o.id)
  WHERE c.company_id=destination AND c.id=new_connection AND c.provider='instagram'
    AND c.status='connected' AND a.status='active'
    AND c.updated_at=CURRENT_TIMESTAMP AND k.created_at=CURRENT_TIMESTAMP
    AND c.xmin=pg_current_xact_id()::xid AND k.xmin=pg_current_xact_id()::xid
    AND a.xmin=pg_current_xact_id()::xid
    AND o.id=authorization_id AND o.initiated_by_user_id=actor
    AND o.purpose IN ('connect','reconnect') AND o.consumed_at IS NOT NULL
    AND o.consumed_at BETWEEN CURRENT_TIMESTAMP-INTERVAL '5 minutes' AND CURRENT_TIMESTAMP
    AND o.cancelled_at IS NULL AND o.failed_at IS NULL AND o.consumed_at<o.expires_at
    AND k.credential_type='instagram_user_access_token' AND k.revoked_at IS NULL
    AND k.expires_at>CURRENT_TIMESTAMP AND c.expires_at=k.expires_at;
  IF NOT FOUND OR account_key IS NULL THEN RETURN false; END IF;

  -- A connection that served another profile has independent callback history.
  IF EXISTS (
    SELECT 1 FROM ia4tube_social.social_meta_subject_mappings
    WHERE company_id=destination AND provider='instagram' AND connection_id=new_connection
      AND subject_digest<>subject
  ) OR EXISTS (
    SELECT 1 FROM ia4tube_social.social_external_accounts
    WHERE company_id=destination AND provider='instagram' AND connection_id=new_connection
      AND external_id<>account_key
  ) THEN RETURN false; END IF;

  -- The owner has the same narrow global SELECT policy as the existing
  -- Meta resolver. Never expose the previous tenant, subject or account.
  SELECT * INTO prior FROM ia4tube_social.social_meta_subject_mappings
   WHERE provider='instagram' AND subject_digest=subject;
  IF NOT FOUND OR prior.company_id=destination OR prior.status<>'active'
     OR prior.digest_version<>'hmac-sha256-app-secret-v1' THEN RETURN false; END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended(prior.company_id::text || ':instagram',0))
     THEN RETURN false; END IF;

  -- Both connection locks held. Recheck all conditions under the source
  -- company's RLS scope. Refuse ambiguous histories, revocations by Meta,
  -- callbacks already processed, outstanding sends or an OAuth in flight.
  PERFORM set_config('ia4tube.company_id',prior.company_id::text,true);
  IF NOT EXISTS (
    SELECT 1 FROM ia4tube_social.social_meta_subject_mappings m
    JOIN ia4tube_social.social_connections c
      ON (c.company_id,c.id,c.provider)=(m.company_id,m.connection_id,m.provider)
    JOIN ia4tube_social.social_external_accounts a
      ON (a.company_id,a.connection_id,a.provider)=(c.company_id,c.id,c.provider)
    WHERE m.company_id=prior.company_id AND m.provider='instagram'
      AND m.subject_digest=subject AND m.status='active' AND m.revision=prior.revision
      AND m.connection_id=prior.connection_id AND m.user_id=prior.user_id
      AND c.status='disconnected' AND c.disconnected_at IS NOT NULL
      AND c.disconnected_at < CURRENT_TIMESTAMP AND c.revoked_at IS NULL
      AND a.external_id=account_key AND a.status='revoked'
  ) OR EXISTS (
    SELECT 1 FROM ia4tube_social.social_compliance_requests
    WHERE company_id=prior.company_id AND provider='instagram'
      AND (subject_digest=subject OR connection_id=prior.connection_id)
  ) OR EXISTS (
    SELECT 1 FROM ia4tube_social.social_meta_subject_mappings
    WHERE company_id=prior.company_id AND connection_id=prior.connection_id
      AND provider='instagram' AND subject_digest<>subject
  ) OR EXISTS (
    SELECT 1 FROM ia4tube_social.social_connections
    WHERE company_id=prior.company_id AND provider='instagram'
      AND status NOT IN ('failed','disconnected','revoked','error')
  ) OR EXISTS (
    SELECT 1 FROM ia4tube_social.social_external_accounts
    WHERE company_id=prior.company_id AND provider='instagram' AND status='active'
  ) OR EXISTS (
    SELECT 1 FROM ia4tube_social.social_publications
    WHERE company_id=prior.company_id AND provider='instagram'
      AND state IN ('ready','publishing','provider_confirming')
  ) OR EXISTS (
    SELECT 1 FROM ia4tube_social.social_oauth_transactions
    WHERE company_id=prior.company_id AND provider='instagram'
      AND consumed_at IS NULL AND failed_at IS NULL AND cancelled_at IS NULL
      AND expires_at>CURRENT_TIMESTAMP
  ) OR EXISTS (
    SELECT 1 FROM ia4tube_social.social_connection_scopes
    WHERE company_id=prior.company_id AND connection_id=prior.connection_id
      AND (expires_at IS NULL OR expires_at>CURRENT_TIMESTAMP)
  ) OR EXISTS (
    SELECT 1 FROM ia4tube_social.social_encrypted_credentials k
    WHERE k.company_id=prior.company_id AND k.provider='instagram'
      AND (k.connection_id=prior.connection_id OR k.oauth_transaction_id IN (
        SELECT id FROM ia4tube_social.social_oauth_transactions
        WHERE company_id=prior.company_id AND connection_id=prior.connection_id AND provider='instagram'
      )) AND (k.revoked_at IS NULL OR k.credential_type NOT IN ('instagram_user_access_token','access_token'))
  ) THEN
    PERFORM set_config('ia4tube.company_id',scope_before,true);
    RETURN false;
  END IF;

  -- Retire only invalidated authorization material. Retain the source
  -- connection, media, published records, audit trail and all other data.
  DELETE FROM ia4tube_social.social_encrypted_credentials k
   WHERE k.company_id=prior.company_id AND k.provider='instagram'
     AND k.credential_type IN ('instagram_user_access_token','access_token')
     AND k.revoked_at IS NOT NULL
     AND (k.connection_id=prior.connection_id OR k.oauth_transaction_id IN (
        SELECT id FROM ia4tube_social.social_oauth_transactions
        WHERE company_id=prior.company_id AND connection_id=prior.connection_id AND provider='instagram'
     ));
  DELETE FROM ia4tube_social.social_meta_subject_mappings
    WHERE company_id=prior.company_id AND connection_id=prior.connection_id
      AND provider='instagram' AND status='active' AND subject_digest=subject
      AND revision=prior.revision;
  GET DIAGNOSTICS released = ROW_COUNT;
  IF released<>1 THEN RAISE EXCEPTION 'instagram_relink_concurrent_change'; END IF;
  INSERT INTO ia4tube_social.social_audit_events
    (company_id,id,event_id,connection_id,provider,action,outcome,details_code)
    VALUES (prior.company_id,gen_random_uuid(),gen_random_uuid(),prior.connection_id,
            'instagram','social.instagram.relink_released','succeeded','retired_disconnected_binding');

  PERFORM set_config('ia4tube.company_id',scope_before,true);
  INSERT INTO ia4tube_social.social_meta_subject_mappings
    (company_id,provider,subject_digest,digest_version,user_id,connection_id,status)
    VALUES (destination,'instagram',subject,prior.digest_version,actor,new_connection,'active');
  INSERT INTO ia4tube_social.social_audit_events
    (company_id,id,event_id,actor_user_id,connection_id,provider,action,outcome,details_code)
    VALUES (destination,gen_random_uuid(),gen_random_uuid(),actor,new_connection,
            'instagram','social.instagram.relink_received','succeeded','fresh_instagram_authorization');
  RETURN true;
END;
$claim$;
REVOKE ALL ON FUNCTION ia4tube_instagram_relink.claim(uuid,uuid,uuid,uuid,text) FROM PUBLIC;
GRANT USAGE ON SCHEMA ia4tube_instagram_relink TO ia4tube_social_runtime;
GRANT EXECUTE ON FUNCTION ia4tube_instagram_relink.claim(uuid,uuid,uuid,uuid,text) TO ia4tube_social_runtime;
