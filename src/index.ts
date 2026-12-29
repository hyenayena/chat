import type {Logger, ModulePlugin} from '../../../src/api.js';
import {createChatCommands} from './commands.js';
import * as kit from './deps/core.js';
import {noopLog} from './deps/core.js';
import {hostSocketPath} from './host/wire.js';
import {stopChatHost} from './host/command.js';
import {isolatedFolders} from './deps/project.js';
import {releaseOpenFlows} from './open-flow.js';
import {setActivityEvents} from './activity.js';
import {setModuleSessionLog} from './module-sessions.js';
import {setPreferredProvider} from './registry.js';
import {chatGallerySection, diffGallerySection, layoutGallerySection, planGallerySection, statusGallerySection, streamGallerySection, toolsGallerySection} from './ui/gallery.js';
import {markdownGallerySection} from './ui/markdown-gallery.js';
import {motionGallerySection} from './ui/motion-gallery.js';

// The gallery is optional: an older core has no registry, and a failure here must not stop the plugin.
// Returns the names it registered, for the module's reload.
function registerGallery(log: Logger): string[] {
	const added: string[] = [];
	try {
		if (typeof kit.registerGallerySection !== 'function') {
			log.warn('gallery section skipped');
			return added;
		}
		for (const section of [chatGallerySection, diffGallerySection, toolsGallerySection, statusGallerySection, planGallerySection, layoutGallerySection, markdownGallerySection, streamGallerySection, motionGallerySection]) {
			if (kit.registerGallerySection(section)) added.push(section.name);
			else log.warn('gallery section skipped', {section: section.name});
		}
	} catch (err) {
		log.warn('gallery section skipped', {err});
	}
	return added;
}

/** Takes the sections out of core's gallery again (an older core cannot: they stay, with the old code). */
function removeGallery(names: readonly string[]): void {
	const remove = (kit as {removeGallerySection?: (name: string) => boolean}).removeGallerySection;
	if (typeof remove === 'function') for (const name of names) remove(name);
}

const plugin: ModulePlugin = host => {
	const log = host.log ?? noopLog;
	log.debug('plugin loaded');
	setModuleSessionLog(log);
	setActivityEvents(host.events);
	const sections = registerGallery(log);
	// A reload (mod reload): the chat in the service ends (its windows join the next one) and nothing of this copy stays.
	host.onDispose?.(async () => {
		setPreferredProvider(undefined);
		releaseOpenFlows();
		removeGallery(sections);
		await stopChatHost();
	});
	return createChatCommands({dataDir: host.dataDir, log, events: host.events, ...(host.devFailure && {devFailure: host.devFailure}), flow: {projectFolders: () => isolatedFolders(host.dataDir), ...(host.build && {build: host.build})}, host: {socketPath: hostSocketPath(process.getuid?.() ?? 0)}});
};

export default plugin;
