-- sales: validate the 0004 check in its own transaction (SHARE UPDATE EXCLUSIVE: reads and writes go on).
ALTER TABLE sales.sales VALIDATE CONSTRAINT sales_change_to_points_check;
