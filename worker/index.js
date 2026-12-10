// Serves the static ReelVault files and answers the phone share-target POST.

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'POST' && url.pathname.replace(/\/$/, '').endsWith('/share-target')) {
      let raw = '';
      try {
        const form = await request.formData();
        raw = [form.get('url'), form.get('text'), form.get('title')].filter(Boolean).join(' ');
      } catch (error) {
        raw = url.search;
      }
      const target = new URL('/', url);
      const match = String(raw).match(/https?:\/\/\S+/);
      if (match) {
        target.searchParams.set('shared', match[0].replace(/[),.;]+$/, ''));
        const hint = String(raw).replace(/https?:\/\/\S+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
        if (hint) target.searchParams.set('text', hint);
      }
      return Response.redirect(target.href, 303);
    }

    return env.ASSETS.fetch(request);
  },
};
