// A test plugin for the SDK's offline install and updates (harness only). It has an mmc-pack.json, a notice and
// settings, and a 1 MB file it only reads when it renders, to show that files loaded later are stored too.
import { MMC, fitBox, canvasToBlob } from './sdk/mmc-plugin.js';

const BUILD_LABEL = 'A'; // change it and run pack.mjs again to make an update

const plugin = MMC.documentConverter({
    manifest: {
        id: 'com.mymediacaster.test.packed',
        name: 'Packed test plugin',
        version: '1.0.0',
        description: 'Tests offline install and updates.',
        handles: { extensions: ['mmcpack'] },
        outputs: ['image/png'],
        notice: { title: 'Packed test plugin', text: 'A test notice: this plugin stores 1 MB for offline use.', licence: 'MIT' },
        settings: [
            { key: 'background', type: 'choice', label: 'Page background', default: 'white',
              options: [{ value: 'white', label: 'White' }, { value: 'dark', label: 'Dark' }] },
            { key: 'bigText', type: 'boolean', label: 'Bigger text', default: false }
        ]
    },
    async open(file) {
        const text = await file.text();
        const W = 800, H = 600;
        return {
            pageCount: 1,
            title: file.name,
            pageSize: () => ({ width: W, height: H }),
            async render(i, box) {
                // A file the plugin only fetches now: it must still come from the offline store.
                const extra = await fetch('extra/data.bin').then((r) => r.arrayBuffer());
                const { width, height, scale } = fitBox(W, H, box);
                const c = new OffscreenCanvas(width, height);
                const g = c.getContext('2d');
                // The settings as they are now (the app sends changes while the plugin runs).
                const { background, bigText } = plugin.settings;
                g.fillStyle = background === 'dark' ? '#222' : '#fff'; g.fillRect(0, 0, width, height);
                g.scale(scale, scale);
                g.fillStyle = background === 'dark' ? '#eee' : '#222'; g.font = `${bigText ? 40 : 28}px sans-serif`;
                g.fillText(`Build ${BUILD_LABEL}: ${text.slice(0, 40)}`, 40, 80);
                g.fillText(`extra/data.bin: ${extra.byteLength} bytes`, 40, 140);
                g.fillText(`Settings: ${background}${bigText ? ', big text' : ''}`, 40, 200);
                return canvasToBlob(c, box.type);
            }
        };
    }
});
