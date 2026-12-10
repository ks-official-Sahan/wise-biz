-- The daily digest job looks up yesterday's selling businesses across all tenants; without this it scans rollup_day.
CREATE INDEX rollup_day_digest_idx ON reporting.rollup_day (business_date, tenant_id) WHERE sales_count > 0;

-- The export reads sales in keyset pages ordered by (business_date, sale_id): the id joins the date index so a page is
-- one index range read, not a sort of the whole date range.
CREATE INDEX sale_facts_date_sale_idx ON reporting.sale_facts (tenant_id, business_date, sale_id);
DROP INDEX reporting.sale_facts_date_idx;
