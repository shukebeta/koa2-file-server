# A simple common FileServer

This project is based on [koa-file-uploader](https://www.npmjs.com/package/koa-file-uploader). Many thanks to the original Author!
It is not only an upload server but also a smart image server.

## File upload server

Requirements:

- You have to use the method "POST"
- The Content-Type header should be set to "multipart/form-data"
- The key-name must be **"img"** 
- Single file upload URI is **/api/upload**
- Multiple file upload URI is **/api/uploadMulti**
- You must send an `Authorization: Bearer <JWT>` header. Both upload URIs require it; a request with no header is rejected with `401`, and one with an invalid or expired token with `403`.
- After JWT validation, the server checks the caller's entitlement at `GET /Entitlement/Status` on the HappyNotes API. A `free` account (including an expired premium account) receives HTTP `403` with `errorCode: 110` and no file is stored. If the entitlement API is unreachable or returns `5xx`, uploads are allowed and a warning is logged.

The token is a JSON Web Token signed with the server's `JWT_SECRET`. This project does not mint tokens — issue them out of band (e.g. from your auth service) with the same secret the server is configured with.

Here's a code snippet to describe how to upload file to this server by node

        let $fileMulti = document.querySelector('input[multiple="multiple"]');
        let $file = document.querySelector('#file');
        const eventHandler = (e) => {
          document.querySelector('#result').innerText = "uploading..."
          var files = e.target.files;
          var form = new FormData();
          for (let file of files) {
            form.append('img', file);
          }
          var request = new XMLHttpRequest();
          let apiUri = '/api/uploadMulti'
          if (e.target.id === 'file') {
            apiUri = '/api/upload'
          }
          request.open("POST", `https://upload.your-domain.com${apiUri}`);
          // Required: a JWT signed with the server's JWT_SECRET, minted out of band.
          const token = 'YOUR_JWT_HERE';
          request.setRequestHeader('Authorization', `Bearer ${token}`);
          request.onreadystatechange = (res) => {
            if (request.readyState === 4 && request.status === 200) {
              document.querySelector('#result').innerText = request.responseText;
              // let data = JSON.parse(request.responseText);

            }
          };
          request.send(form);
        }
        $file.addEventListener('change', eventHandler);
        $fileMulti.addEventListener('change', eventHandler);

### Single file upload

**POST** one image file to **/api/upload**, `<input type="file" name="img" />`
You can read the source code of `index.js` in the fileServer folder as a reference.

Response:

    {
        "success":true,
        "errorCode":0,
        "msg":"success",
        "data": {
            "id": 23,
            "md5": "d8c933893793745228282aaed6141ce5",
            "path": "/50/99/",
            "fileName": "weibo-abnormal.png",
            "fileExt": ".png",
            "refCount": 3,
            "createdAt": 1727908785,
            "updatedAt": 1727908785,
            "url": "http://localhost:3333/320/50/99/d8c933893793745228282aaed6141ce5.png",
            "originalName": "weibo-abnormal.png",
            "fileSize": 20480
        }
    }

### Multiple file upload

Post multiple image file to **/api/uploadMulti**, `<input type="file" multiple="multiple" name="img" />`
You can read the source code of `index.js` in the fileServer folder as a reference.

Response:

    {
        "success":true,
        "errorCode":0,
        "msg":"success",
        "data":[{
            "id": 23,
            "md5": "d8c933893793745228282aaed6141ce5",
            "path": "/50/99/",
            "fileName": "weibo-abnormal.png",
            "fileExt": ".png",
            "refCount": 3,
            "createdAt": 1727908785,
            "updatedAt": 1727908785,
            "url": "http://localhost:3333/320/50/99/d8c933893793745228282aaed6141ce5.png",
            "originalName": "weibo-abnormal.png",
            "fileSize": 20480
        }, {
            "id": 24,
            "md5": "d8c933893793745228282aaed6141ce5",
            "path": "/50/99/",
            "fileName": "weibo-abnormal.png",
            "fileExt": ".png",
            "refCount": 3,
            "createdAt": 1727908785,
            "updatedAt": 1727908785,
            "url": "http://localhost:3333/320/50/99/d8c933893793745228282aaed6141ce5.png",
            "originalName": "weibo-abnormal.png",
            "fileSize": 20480
        }, 
        ...
        ]
    }
    
## Per-user file release

The HappyNotes API owns the `FileUpload` table migration. It contains `Id`,
`FileId` (the `Files.Id` value), `UserId`, `UploadCount`, `CreatedAt`, and
`UpdatedAt` (Unix seconds), with a unique `(FileId, UserId)` pair. Each upload
increments `Files.RefCount` and the matching user's `UploadCount` when the JWT
contains a positive integer
`http://schemas.xmlsoap.org/ws/2005/05/identity/claims/nameidentifier` claim.
Uploads without that claim, or while the optional table is unavailable, remain
retained without attribution.

The file-release endpoints require a JWT signed with `JWT_SECRET` containing
`purpose: "file-release"` and the same numeric nameidentifier as the `{userId}`
path parameter. Normal login tokens are not accepted.

- **GET** `/api/users/{userId}/files` returns `data: [{ "md5": "..." }]` for
  that user's attributed files.
- **DELETE** `/api/users/{userId}/files/{md5}?deleteFile=true|false` removes
  that user's attribution and returns `data: { "result": "deleted" | "kept" | "absent" }`.
  The physical file and `Files` row are deleted only when `deleteFile=true`,
  that user is the sole uploader, and `Files.RefCount` equals their
  `UploadCount`; otherwise the file is kept and its reference count is reduced.

## Upload progress (optional)

To track an in-flight upload, generate a random `uploadId` on the client and send it with the upload request — either as a `?uploadId=<id>` query parameter (which also enables live transfer progress) or as an `uploadId` form field. The demo page at `/` shows one way. Two endpoints are keyed on that id:

- **`GET /api/progress/:uploadId`** — a Server-Sent Events stream (`text/event-stream`) that pushes progress snapshots as the upload transfers and processes.
- **`GET /api/upload/status/:uploadId`** — a one-shot JSON snapshot of the same state; `404` if the id is unknown.

These endpoints are **not** JWT-guarded: the browser `EventSource` API cannot set an `Authorization` header, so the `uploadId` itself acts as a capability token. Generate it with cryptographic randomness and treat it as a secret — anyone who knows an `uploadId` can read that upload's progress.

## install & setup & run

	git clone git@github.com:shukebeta/koa2-file-server.git
	cd koa2-file-server
	npm install
    cp .env.example .env	
    # modify your .env file to fit your environment
    # ensure your database is ready.
	docker-compose up -d
    # check the last section of this README file to setup an image server for showing the images you uploaded locally.
    # launch your browser and navigate to http://localhost:{the port number you set in your .env file}

## Production deployment

Production has one deployment path. From xps, run:

    ./deploy-koa2-file-server sydney2 production

sydney2 hosts both environments in separate checkouts: production in `~/koa2-file-server`, staging in `~/koa2-file-server-staging`. The `.deployment-environment` marker in each checkout keeps a checkout to one environment, so a checkout that runs production is never redeployed as staging and the other way round.

The script uses the `MYSQL_PASSWORD`, `JWT_SECRET`, and `IMG_SERVER` values from sydney2's login environment. It updates the fast-forward-only checkout, renders the ignored `.env`, preserves the host-backed `/home/ubuntu/data/files` storage through `FILE_STORAGE_PATH`, checks environment key names before and after the restart, installs the tracked nginx vhost, and runs the browser-view upload probe. Secret values are never stored in this repository or printed by the deploy script.

Before running it, the xps checkout must be clean and synchronized with a freshly fetched `origin/master`; the wrapper refuses to upload a script from a dirty or stale checkout. Compose-compatible host values containing ordinary backslashes are preserved; a value ending in a backslash or containing a backslash immediately before a single quote is rejected before `.env` is replaced.

Do not hand-edit the production checkout's `docker-compose.yml`, `.env`, or nginx vhost. A failed nginx syntax check restores the previous vhost and leaves the deploy unsuccessful.

## Staging deployment

Staging runs on the same host as production, on its own port, container name and storage directory, so the two environments never share a container, a port or a file. From xps, run:

    ./deploy-koa2-file-server sydney2 staging

A staging deployment reads its secrets from `~/.koa2-deploy/staging.env` on the host instead of the login environment, because the login environment carries the production values. The file holds one literal `KEY=VALUE` line per secret and is parsed, never sourced:

    MYSQL_PASSWORD=<staging database password>
    JWT_SECRET=<staging HappyNotes API signing key>
    IMG_SERVER=https://staging-happynotes-img.dev.shukebeta.com

The staging deployment unsets the login environment's values first, so a key the file omits fails the deployment instead of silently falling back to a production value, and it rejects a secret that still holds a sample placeholder such as `sample-img-server`. It renders `~/koa2-file-server-staging/.env` from [`.env.staging`](.env.staging) (staging port `3002`, container `file-server-staging`, storage `/data/files`), starts the container, installs the tracked staging vhost and writes the `.deployment-environment` marker.

The staging vhost for `staging-happynotes-img-uploader.dev.shukebeta.com` is tracked at [`deploy/nginx/staging-happynotes-img-uploader.conf`](deploy/nginx/staging-happynotes-img-uploader.conf) and is installed over `/etc/nginx/conf.d/staging-happynotes-img-uploader.dev.shukebeta.com.conf`. The staging image server is a separate service: publish it on `3334`/`4445` over `/data/files` with a local compose override in `~/responsive-image-server-staging`, because compose appends `ports` lists when it merges override files:

    services:
      nginx:
        ports: !override
          - "3334:80"
          - "4445:4444"

Check `docker compose config` shows only `3334` and `4445` before starting it, and point the staging image vhost `/etc/nginx/conf.d/staging-happynotes-img.dev.shukebeta.com.conf` at `127.0.0.1:3334`; the production image vhost keeps `3333`.

If a first staging deployment fails after the container was started, the marker was not written yet, so a retry is refused as "assumed production". Run `docker compose down` in `~/koa2-file-server-staging` and deploy again.

## Production nginx vhost

The production vhost for `happynotes-img-uploader.shukebeta.com` is tracked at [`deploy/nginx/happynotes-img-uploader.conf`](deploy/nginx/happynotes-img-uploader.conf). Edit that vhost only through this repository; do not hand-edit the copy on Sydney2. The `nginx-happynotes-uploader.conf` and `nginx-updated-zhw-happynotes-img-uploader.conf` files are legacy examples, not production configuration.

The `nginx-cors` pull-request check runs the app behind nginx. It derives a temporary TLS-free test copy of the tracked vhost, so CI never changes the production configuration.

## Config

a sample file is located at [`.env.example`](.env.example)
A .env file located in the root directory of the application stores its configuration data.

here is an example of the content of .env file:

    # the internal upload server port
    PORT=3000

    # cors setup
    ALLOWED_ORIGIN_SUFFIX=localhost,yourdomain.com

    # <input type=file name="img" />
    FILE_FIELD_NAME=img

    # allowed file type
    ALLOWED_EXT=.png,.jpg,.gif,.jpeg

    # 2048 means 2048 KB
    MAX_FILE_SIZE=2048

    # absolute dir is prefered
    DESTINATION=/data/files

    # the api uri for single file upload
    API_URI=/api/upload

    # the api uri for multiple file upload
    API_URI_MULTI=/api/uploadMulti

    # required at startup: HappyNotes API base URL for upload entitlement checks
    HAPPYNOTES_API_BASE_URL=https://api.example.com

    # db config start (sole source of the DB connection; NODE_ENV need not be set)
    DB_HOST=yourhost
    DB_PORT=3306
    DB_NAME=yourdbname
    DB_USERNAME=yourdbusername
    DB_PASSWORD=yourdbpassword
    DB_DIALECT=mysql
	# db config end

	# the image server for image display 
	IMG_SERVER=http://img.sample.domain.com

## About database migration
https://stackoverflow.com/questions/27835801/how-to-auto-generate-migrations-with-sequelize-cli-from-sequelize-models

- run `npx sequelize db:migrate` to initialize the `Files` table in your specified database.

## Want a responsive image server? check out the following project, and you can set up one in a few minutes

[Responsive image server](https://github.com/shukebeta/responsive-image-server)
