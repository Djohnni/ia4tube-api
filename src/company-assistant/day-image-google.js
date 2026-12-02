"use strict";

const { isGoogleSubjectForOwner } = require("../social/production-session");

function storedGoogleSubject(owner, client) {
  if (client?.ativo !== true || client.login_tipo !== "google" ||
      (client.cadastro_automatico === true && client.conta_finalizada !== true)) return "";

  const subject = client.google_id;
  return isGoogleSubjectForOwner(owner, subject) ? subject : "";
}

// Claims come from the production session authenticator, after verifying the JWT.
function authenticatedGoogleSubject(claims, client) {
  const owner = claims?.whatsapp;
  if (claims?.token_version !== 2 || claims.sub !== owner || claims.company_id !== owner) return "";

  const subject = storedGoogleSubject(owner, client);
  return subject === claims.google_campaign_sub ? subject : "";
}

module.exports = { authenticatedGoogleSubject, storedGoogleSubject };
