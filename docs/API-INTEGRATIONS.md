# API integrations plan

The first integration target is Meta for Facebook Pages and Instagram Professional accounts, followed by YouTube. Before implementation, verify current OAuth scopes, supported media types, rate limits, and account requirements for each provider.

All provider credentials must be encrypted at rest. The browser should never receive long-lived provider tokens.

## Meta implementation boundary

`packages/integrations/src/meta.ts` implements the server-side Meta OAuth and publishing boundary. It uses the Graph API version from `META_GRAPH_VERSION` and requires `META_CLIENT_ID`, `META_CLIENT_SECRET`, and `META_REDIRECT_URI`.

`packages/integrations/src/youtube.ts` implements the server-side Google OAuth and YouTube video publishing boundary. It uses `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, and `YOUTUBE_REDIRECT_URI`, requests the `youtube.upload` scope, resolves the authenticated channel, refreshes access tokens when a refresh token exists, and publishes video media with `videos.insert`.

`packages/integrations/src/tiktok.ts` implements TikTok Login Kit OAuth and Content Posting API Direct Post for videos. It uses `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET`, and `TIKTOK_REDIRECT_URI`, requests `user.info.basic` and `video.publish`, refreshes tokens, resolves the TikTok user, and sends video metadata plus a verified public URL to the Direct Post initialization endpoint.

The Facebook Page flow requests the Page/account permissions needed for Page publishing, while the Instagram flow requires a Professional Instagram account connected to a Facebook Page. The adapter deliberately returns a configuration error when credentials are missing rather than silently falling back to an unsafe login flow.

Reference documentation:

- https://developers.facebook.com/docs/graph-api/reference/page/feed/
- https://developers.facebook.com/docs/instagram-api/guides/content-publishing
- https://developers.tiktok.com/docs/en/login-kit-web
- https://developers.tiktok.com/docs/en/content-posting-api-reference-direct-post
