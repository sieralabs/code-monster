import { createServer } from 'node:http'

const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Calibration fixture</title>
    <style>
      body { margin: 0; font-family: sans-serif; }
      main { padding: 1rem; }
      .primary-button { box-sizing: border-box; width: 100%; max-width: 20rem; padding: 0.75rem 1rem; }
    </style>
  </head>
  <body>
    <main>
      <button class="primary-button" type="button">Save profile</button>
    </main>
  </body>
</html>`

const server = createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  response.end(html)
})

const port = Number(process.env.PORT ?? 3099)
server.listen(port, 'localhost', () => {
  console.log(`calibration server listening on ${port}`)
})
