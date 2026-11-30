-- Runs once, when the container's data volume is first created (`npm run db:up` / `db:reset`).
-- Database tests (`npm run test:db`) use this separate database, so test data is never seen by
-- the running app (which, for example, recovers every Running job it finds on startup).
create database mastra_spike_test;
