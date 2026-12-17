# Creator Exchange

The Maximal release imports the public worker.js bundle beside this wrapper. Creator Exchange binds CreatorService privately via Cloudflare. Keep this entrypoint on future releases. Bundle the Studio normally and place this module alongside worker.js as creator-service.js with creator-service.js as the entry module. Verify both the public catalog and the protected health route after deployment. The release script in creator-exchange checks the wrapper and retains the existing Worker secrets. No Studio token is distributed to creators.
