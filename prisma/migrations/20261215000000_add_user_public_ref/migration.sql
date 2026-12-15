ALTER TABLE `users`
  ADD COLUMN `publicRef` VARCHAR(36) NULL;

UPDATE `users`
SET `publicRef` = CONCAT('usr_', LOWER(REPLACE(UUID(), '-', '')))
WHERE `publicRef` IS NULL;

ALTER TABLE `users`
  MODIFY COLUMN `publicRef` VARCHAR(32) NOT NULL,
  ADD UNIQUE INDEX `uq_users_public_ref` (`publicRef`);
