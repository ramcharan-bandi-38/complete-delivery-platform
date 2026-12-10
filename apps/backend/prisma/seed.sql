-- Initial Operational Seed Data (Idempotent)
-- Default Admin Password: Admin@2026!Strong (Argon2id hash)
INSERT INTO users (id, role, email, phone, password_hash, is_phone_verified, status)
VALUES (
  '11111111-1111-1111-1111-111111111111',
  'ADMIN',
  'admin@deliveryplatform.com',
  '+919000000001',
  '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHR2YWx1ZTEyMw$9n3K8vQx1zL5mP2wR7tY4uI8oP0aS3dF6gH9jK2lZ5x',
  TRUE,
  'ACTIVE'
) ON CONFLICT (phone) DO NOTHING;

INSERT INTO admin_users (user_id, full_name, department, permissions)
VALUES (
  '11111111-1111-1111-1111-111111111111',
  'System Operations Admin',
  'SUPER_ADMIN',
  '["ALL"]'::jsonb
) ON CONFLICT (user_id) DO NOTHING;

-- Seed Global Product Categories
INSERT INTO product_categories (id, store_id, name, slug, sort_order, is_active)
VALUES
  ('22222222-2222-2222-2222-222222222201', NULL, 'Fresh Produce', 'fresh-produce', 1, TRUE),
  ('22222222-2222-2222-2222-222222222202', NULL, 'Dairy & Bakery', 'dairy-bakery', 2, TRUE),
  ('22222222-2222-2222-2222-222222222203', NULL, 'Hot Meals', 'hot-meals', 3, TRUE),
  ('22222222-2222-2222-2222-222222222204', NULL, 'Beverages', 'beverages', 4, TRUE),
  ('22222222-2222-2222-2222-222222222205', NULL, 'Pharmacy & Essentials', 'pharmacy-essentials', 5, TRUE)
ON CONFLICT DO NOTHING;
