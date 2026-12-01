#!/bin/sh
# Executed only when the staging PostgreSQL volume is first initialized.
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<'SQL'
\getenv identity_password IDENTITY_DB_PASSWORD
\getenv prepaid_password PREPAID_DB_PASSWORD
\getenv network_password NETWORK_DB_PASSWORD
\getenv notification_password NOTIFICATION_DB_PASSWORD
\getenv assistant_password ASSISTANT_DB_PASSWORD
CREATE ROLE pasofi_identity LOGIN PASSWORD :'identity_password';
CREATE DATABASE pasofi_identity OWNER pasofi_identity;
REVOKE ALL ON DATABASE pasofi_identity FROM PUBLIC;
CREATE ROLE pasofi_prepaid_access LOGIN PASSWORD :'prepaid_password';
CREATE DATABASE pasofi_prepaid_access OWNER pasofi_prepaid_access;
REVOKE ALL ON DATABASE pasofi_prepaid_access FROM PUBLIC;
CREATE ROLE pasofi_network LOGIN PASSWORD :'network_password';
CREATE DATABASE pasofi_network OWNER pasofi_network;
REVOKE ALL ON DATABASE pasofi_network FROM PUBLIC;
CREATE ROLE pasofi_notification LOGIN PASSWORD :'notification_password';
CREATE DATABASE pasofi_notification OWNER pasofi_notification;
REVOKE ALL ON DATABASE pasofi_notification FROM PUBLIC;
CREATE ROLE pasofi_assistant LOGIN PASSWORD :'assistant_password';
CREATE DATABASE pasofi_assistant OWNER pasofi_assistant;
REVOKE ALL ON DATABASE pasofi_assistant FROM PUBLIC;
SQL
