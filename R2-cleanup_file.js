#!/usr/bin/env node

/**
 * Delete images and videos from R2 bucket using S3-compatible API
 * This connects directly to production R2, not local dev
 * 
 * Usage:
 *   node scripts/delete-r2-media-s3.js [--dry-run]
 * 
 * Requires R2 credentials in environment or .dev.vars:
 *   R2_ACCOUNT_ID=your_account_id
 *   R2_ACCESS_KEY_ID=your_access_key
 *   R2_SECRET_ACCESS_KEY=your_secret_key
 */

const readline = require('readline');
const path = require('path');

// Try to load dotenv, but don't fail if it's not available
try {
  require('dotenv').config({ path: path.join(__dirname, '../.dev.vars') });
} catch (e) {
  // dotenv not available, continue without it
}

// Require AWS SDK
const { S3Client, ListObjectsV2Command, DeleteObjectsCommand } = require('@aws-sdk/client-s3');

const BUCKET_NAME = '';
const DRY_RUN = process.argv.includes('--dry-run');

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

function question(query) {
  return new Promise(resolve => rl.question(query, resolve));
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  }
  return `${(bytes / 1024).toFixed(2)} KB`;
}

// Initialize S3 client for R2
const accountId = process.env.R2_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID || '';
const accessKeyId = process.env.R2_ACCESS_KEY_ID || process.env.CLOUDFLARE_R2_ACCESS_KEY_ID;
const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY || process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY;

if (!accountId) {
  console.error('❌ Missing Cloudflare Account ID!');
  console.error('   Set R2_ACCOUNT_ID or CLOUDFLARE_ACCOUNT_ID environment variable');
  process.exit(1);
}

if (!accessKeyId || !secretAccessKey) {
  console.error('❌ Missing R2 API credentials!');
  console.error('   Set these environment variables or add to .dev.vars:');
  console.error('   - R2_ACCESS_KEY_ID (or CLOUDFLARE_R2_ACCESS_KEY_ID)');
  console.error('   - R2_SECRET_ACCESS_KEY (or CLOUDFLARE_R2_SECRET_ACCESS_KEY)');
  console.error('\n   📝 How to get R2 API credentials:');
  console.error('   1. Go to: https://dash.cloudflare.com');
  console.error('   2. Navigate to: R2 > Manage R2 API Tokens');
  console.error('   3. Click "Create API token"');
  console.error('   4. Give it a name (e.g., "R2 Cleanup Script")');
  console.error('   5. Set permissions: Object Read & Write');
  console.error('   6. Copy the Access Key ID and Secret Access Key');
  console.error('   7. Add them to .dev.vars file:');
  console.error('      R2_ACCESS_KEY_ID=your_access_key_id');
  console.error('      R2_SECRET_ACCESS_KEY=your_secret_access_key');
  console.error('\n   ⚠️  Note: These are different from your Cloudflare API token!');
  process.exit(1);
}

const s3Client = new S3Client({
  region: 'auto',
  endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId,
    secretAccessKey,
  },
});

async function listObjects(prefix) {
  console.log(`\n📋 Listing objects with prefix '${prefix}'...`);
  
  const keys = [];
  let continuationToken;
  let totalSize = 0;
  
  do {
    const command = new ListObjectsV2Command({
      Bucket: BUCKET_NAME,
      Prefix: prefix,
      ContinuationToken: continuationToken,
      MaxKeys: 1000,
    });
    
    const response = await s3Client.send(command);
    
    if (response.Contents && response.Contents.length > 0) {
      for (const obj of response.Contents) {
        keys.push(obj.Key);
        totalSize += obj.Size || 0;
      }
      
      if (keys.length > 0 && keys.length % 1000 === 0) {
        process.stdout.write(`   Found ${keys.length} objects...\r`);
      }
    }
    
    continuationToken = response.NextContinuationToken;
  } while (continuationToken);
  
  return { keys, totalSize };
}

async function deleteObjects(prefix, type) {
  const { keys, totalSize } = await listObjects(prefix);
  
  if (keys.length === 0) {
    console.log(`   ✅ No ${type} files found`);
    return { deleted: 0, errors: 0 };
  }
  
  console.log(`   Found ${keys.length} ${type} files (${formatBytes(totalSize)})`);
  
  if (DRY_RUN) {
    console.log(`   [DRY RUN] Would delete ${keys.length} ${type} files`);
    if (keys.length > 0) {
      console.log(`   Example keys:`);
      keys.slice(0, 5).forEach(key => console.log(`     - ${key}`));
      if (keys.length > 5) {
        console.log(`     ... and ${keys.length - 5} more files`);
      }
    }
    return { deleted: 0, errors: 0 };
  }
  
  // Ask for confirmation
  const answer = await question(`\n   ⚠️  Delete ${keys.length} ${type} files (${formatBytes(totalSize)})? (yes/no): `);
  if (answer.toLowerCase() !== 'yes' && answer.toLowerCase() !== 'y') {
    console.log(`   ❌ Skipped ${type} files`);
    return { deleted: 0, errors: 0 };
  }
  
  console.log(`   🗑️  Deleting ${type} files...`);
  let deleted = 0;
  let errors = 0;
  
  // Delete in batches of 1000 (S3 API limit)
  const batchSize = 1000;
  for (let i = 0; i < keys.length; i += batchSize) {
    const batch = keys.slice(i, i + batchSize);
    
    try {
      const deleteCommand = new DeleteObjectsCommand({
        Bucket: BUCKET_NAME,
        Delete: {
          Objects: batch.map(key => ({ Key: key })),
          Quiet: false,
        },
      });
      
      const response = await s3Client.send(deleteCommand);
      
      if (response.Deleted) {
        deleted += response.Deleted.length;
      }
      
      if (response.Errors && response.Errors.length > 0) {
        errors += response.Errors.length;
        response.Errors.forEach(err => {
          console.error(`\n   ❌ Error deleting ${err.Key}: ${err.Message}`);
        });
      }
      
      process.stdout.write(`   Deleted ${deleted}/${keys.length} files...\r`);
    } catch (error) {
      errors += batch.length;
      console.error(`\n   ❌ Batch delete error: ${error.message}`);
    }
  }
  
  console.log(`\n   ✅ Deleted ${deleted} ${type} files (${errors} errors)`);
  return { deleted, errors };
}

async function main() {
  console.log('🧹 R2 Cleanup Script - Delete Images & Videos (S3 API)');
  console.log('='.repeat(60));
  console.log(`Bucket: ${BUCKET_NAME}`);
  console.log(`Account ID: ${accountId}`);
  
  if (DRY_RUN) {
    console.log('🔍 DRY RUN MODE - No files will be deleted');
  }
  
  try {
    // Test connection
    console.log('\n🔍 Testing R2 connection...');
    const testCommand = new ListObjectsV2Command({
      Bucket: BUCKET_NAME,
      MaxKeys: 5,
    });
    const testResponse = await s3Client.send(testCommand);
    console.log(`   ✅ Connected! Found ${testResponse.KeyCount || 0} objects in bucket`);
    if (testResponse.Contents && testResponse.Contents.length > 0) {
      console.log(`   Sample keys: ${testResponse.Contents.slice(0, 3).map(o => o.Key).join(', ')}`);
    }
    
    // Delete images (includes images/full/ and images/previews/)
    await deleteObjects('images/', 'images');
    
    // Delete videos (includes videos/full/ and videos/previews/)
    await deleteObjects('videos/', 'videos');
    
    console.log('\n' + '='.repeat(60));
    if (DRY_RUN) {
      console.log('✅ Dry run complete. Run without --dry-run to delete files.');
    } else {
      console.log('✅ Cleanup complete!');
    }
    console.log('='.repeat(60));
  } catch (error) {
    console.error('\n❌ Error:', error.message);
    if (error.stack) {
      console.error(error.stack);
    }
    if (error.name === 'NoSuchBucket') {
      console.error('\n💡 Make sure the bucket name is correct and you have access to it.');
    }
    process.exit(1);
  } finally {
    rl.close();
  }
}

main().catch(console.error);

