import path from "path";
import {
  artifactBasenameForRepoImage,
  collectRequestedImageOutputs,
  disclaimsImageGeneration,
  hasRequestedImageGenerationOutput,
  requestsArtifactDownload,
  resolveRepoImageDestination,
  uniqueNormalizedPlannerPaths,
} from "./image-outputs.js";
import {
  declaresOnlyArtifactScope,
  getCreateFileKindSummary,
  isArtifactScopedPath,
} from "./plan-routing.js";

const GENERATED_IMAGE_FORMATS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const NON_GENERATABLE_IMAGE_FORMATS = new Set([
  ".svg", ".gif", ".avif", ".bmp", ".tif", ".tiff", ".ico",
]);

export function translateDependenciesForSplit(dependencies, splitIndex, splitTaskCount) {
  const offset = splitTaskCount - 1;
  return [...new Set((Array.isArray(dependencies) ? dependencies : [])
    .filter(Number.isInteger)
    .map((dependencyIndex) => dependencyIndex > splitIndex
      ? dependencyIndex + offset
      : dependencyIndex))];
}

function generatedRasterPath(value) {
  const normalized = String(value || "").replace(/\\/g, "/").trim();
  const ext = path.posix.extname(normalized).toLowerCase();
  if (!ext || GENERATED_IMAGE_FORMATS.has(ext) || !NON_GENERATABLE_IMAGE_FORMATS.has(ext)) return normalized;
  return `${normalized.slice(0, -ext.length)}.png`;
}

// Resolve a download before the generated-format pass rewrites file names
// across the plan. A repository edit or an upload keeps its own routing.
export function normalizeArtifactDownloadTask(task, artifactDirAbs) {
  if (!task || !["dev", "artificer", "image", "content"].includes(task.job_type || "dev")
    || !["code", "image", "content"].includes(task.task_mode || "code")
    || !requestsArtifactDownload(task)) return null;
  const files = getCreateFileKindSummary(task, artifactDirAbs);
  // HTML is also a supported download format, e.g. a listing page.
  if (files.codeFiles.some(file => !/\.html?$/i.test(file))) return null;
  const namedArtifacts = task.job_type === "artificer"
    && !task.files_to_modify?.length && !task.files_to_delete?.length
    && files.createFiles.length > 0 && files.createFiles.every(file => !file.includes("/"));
  if (!namedArtifacts && !declaresOnlyArtifactScope(task, artifactDirAbs)) return null;
  return { ...task, job_type: "artificer", task_mode: "content", needs_image_generation: false, _file_kind_split_done: true };
}

export function normalizeExplicitImageGenerationTask(task) {
  const declared = Array.isArray(task?.files_to_create) ? task.files_to_create : [];
  const replacements = declared
    .map((file) => [String(file || ""), generatedRasterPath(file)])
    .filter(([from, to]) => from && to && from !== to);
  if (replacements.length === 0) return { task, replacements: [] };

  const rewriteText = (value) => {
    if (typeof value !== "string") return value;
    let rewritten = value;
    for (const [from, to] of replacements) rewritten = rewritten.split(from).join(to);
    return rewritten;
  };
  return {
    task: {
      ...task,
      task_spec: rewriteText(task.task_spec),
      instructions: rewriteText(task.instructions),
      success_criteria: Array.isArray(task.success_criteria)
        ? task.success_criteria.map(rewriteText)
        : rewriteText(task.success_criteria),
      files_to_create: declared.map(generatedRasterPath),
    },
    replacements,
  };
}

/**
 * A generated image declared by bare name ("logo.svg") reaches the repository
 * only where the plan puts it: a promote mapping of that name, or the
 * producer's declared output root. Add those whole paths to the renames so
 * other tasks naming them follow the rename; an unrelated file that merely
 * shares the basename does not.
 */
export function imageRenamesWithLinkedPaths(tasks = [], replacements = []) {
  const pairs = new Map(replacements);
  const join = (dir, name) => path.posix.join(String(dir).replace(/\\/g, "/"), name);
  for (const [from, to] of replacements) {
    if (from.includes("/")) continue;
    for (const task of Array.isArray(tasks) ? tasks : []) {
      for (const mapping of Array.isArray(task?.mappings) ? task.mappings : []) {
        const dest = typeof mapping?.dest === "string" ? mapping.dest.replace(/\\/g, "/") : "";
        if (mapping?.pattern !== from || !dest) continue;
        if (path.posix.basename(dest) === from) pairs.set(dest, join(path.posix.dirname(dest), to));
        else if (dest.endsWith("/") || !path.posix.extname(dest)) pairs.set(join(dest, from), join(dest, to));
      }
      const createsIt = Array.isArray(task?.files_to_create)
        && (task.files_to_create.includes(from) || task.files_to_create.includes(to));
      if (createsIt && typeof task.output_root === "string" && task.output_root) {
        pairs.set(join(task.output_root, from), join(task.output_root, to));
      }
    }
  }
  return [...pairs.entries()];
}

const PATH_CHAR = String.raw`[\w@./\\-]`;

function wholePathPattern(value) {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Not inside a longer path: no path character before it, and none after
  // it except a sentence-ending period.
  return new RegExp(`(?<!${PATH_CHAR})${escaped}(?!${PATH_CHAR}*[\\w@/\\\\-])`, "g");
}

export function rewriteTaskImageOutputPaths(task, replacements = []) {
  if (!task || !Array.isArray(replacements) || replacements.length === 0) return task;
  const renames = new Map(replacements);
  const rewritePath = (value) => (typeof value === "string" && renames.has(value) ? renames.get(value) : value);
  // Longer paths first, so a directory-qualified rename is not preempted.
  const textRenames = [...renames.entries()]
    .sort(([left], [right]) => right.length - left.length)
    .map(([from, to]) => [wholePathPattern(from), to]);
  const rewriteText = (value) => {
    if (typeof value !== "string") return value;
    let rewritten = value;
    for (const [pattern, to] of textRenames) rewritten = rewritten.replace(pattern, () => to);
    return rewritten;
  };
  return {
    ...task,
    task_spec: rewriteText(task.task_spec),
    instructions: rewriteText(task.instructions),
    success_criteria: Array.isArray(task.success_criteria)
      ? task.success_criteria.map(rewriteText)
      : rewriteText(task.success_criteria),
    files_to_modify: Array.isArray(task.files_to_modify)
      ? task.files_to_modify.map(rewritePath)
      : task.files_to_modify,
    files_to_create: Array.isArray(task.files_to_create)
      ? task.files_to_create.map(rewritePath)
      : task.files_to_create,
    mappings: Array.isArray(task.mappings)
      ? task.mappings.map((mapping) => ({
          ...mapping,
          pattern: rewritePath(mapping?.pattern),
          dest: rewritePath(mapping?.dest),
        }))
      : task.mappings,
  };
}

export function resolvePromoteSourceDir(task, tasks, artifactDirAbs) {
  const normalizedArtifactRoot = String(artifactDirAbs || "").replace(/\\/g, "/").replace(/\/+$/, "");
  const normalizedSource = String(task?.source_dir || "").replace(/\\/g, "/").replace(/\/+$/, "");
  const candidateIndexes = [];
  if (Number.isInteger(task?._split_promote_source_index)) {
    candidateIndexes.push(task._split_promote_source_index);
  }
  if (Array.isArray(task?.depends_on_index)) {
    for (const depIdx of task.depends_on_index) {
      if (Number.isInteger(depIdx)) candidateIndexes.push(depIdx);
    }
  }

  const shouldInfer = candidateIndexes.length > 0
    && (!normalizedSource || normalizedSource === normalizedArtifactRoot);
  if (!shouldInfer) return task?.source_dir || null;

  const sources = artifactSourceCandidates(task, tasks);
  const mappings = Array.isArray(task?.mappings) ? task.mappings : [];
  if (mappings.length > 0) {
    const selected = mappings.map((mapping) => bestSourceForMapping(mapping, sources));
    if (selected.every((source) => source && source.sourceDir === selected[0]?.sourceDir)) return selected[0].sourceDir;
    return task?.source_dir || null;
  }
  if (sources.length > 0) return sources[0].sourceDir;
  return task?.source_dir || null;
}

function normalizePromotePath(value) {
  return String(value || "").replace(/\\/g, "/").trim().replace(/\/+$/, "");
}

function mappingBasename(mapping) {
  const pattern = String(mapping?.pattern || "").trim().replace(/\\/g, "/");
  if (!pattern || /[*?[\]{}]/.test(pattern)) return null;
  const basename = path.posix.basename(pattern);
  return basename && basename !== "." && basename !== ".." ? basename : null;
}

function artifactSourceCandidates(task, tasks) {
  const indexes = [];
  if (Number.isInteger(task?._split_promote_source_index)) {
    indexes.push(task._split_promote_source_index);
  }
  if (Array.isArray(task?.depends_on_index)) {
    for (const depIdx of task.depends_on_index) {
      if (Number.isInteger(depIdx)) indexes.push(depIdx);
    }
  }

  const seen = new Set();
  const depths = new Map(indexes.map((index) => [index, 0]));
  const candidates = [];
  for (const index of indexes) {
    if (seen.has(index)) continue;
    seen.add(index);
    const sourceTask = tasks?.[index];
    // Completion dependencies can point at the last piece of a split. Walk
    // through that piece to find the task that actually declares each file.
    for (const upstream of sourceTask?.depends_on_index || []) {
      if (Number.isInteger(upstream) && !depths.has(upstream)) {
        depths.set(upstream, depths.get(index) + 1);
        indexes.push(upstream);
      }
    }
    const sourceDir = normalizePromotePath(sourceTask?.output_root);
    if (!sourceDir) continue;
    const declaredFiles = Array.isArray(sourceTask?.files_to_create) ? sourceTask.files_to_create : [];
    const files = declaredFiles.length > 0 ? declaredFiles : collectRequestedImageOutputs(sourceTask || {});
    const declaredBasenames = new Set(files
      .map((file) => path.posix.basename(String(file || "").replace(/\\/g, "/")))
      .filter(Boolean));
    const text = [
      sourceTask?.title || "",
      sourceTask?.task_spec || "",
      sourceTask?.instructions || "",
      ...(Array.isArray(sourceTask?.success_criteria) ? sourceTask.success_criteria : [sourceTask?.success_criteria || ""]),
    ].join("\n").toLowerCase();
    candidates.push({
      index,
      pinned: index === task._split_promote_source_index,
      depth: depths.get(index),
      sourceDir,
      declaredBasenames,
      hasDeclaredFiles: declaredFiles.length > 0,
      text,
    });
  }
  return candidates;
}

function scoreMappingForSource(mapping, source) {
  const basename = mappingBasename(mapping);
  if (!basename) {
    const pattern = String(mapping?.pattern || "");
    if (pattern.startsWith("*.")) {
      return [...source.declaredBasenames].some((name) => name.endsWith(pattern.slice(1))) ? 100 : 0;
    }
    return 0;
  }
  const lowered = basename.toLowerCase();
  if (source.declaredBasenames.has(basename)) return 100;
  for (const declared of source.declaredBasenames) {
    if (declared.toLowerCase() === lowered) return 100;
  }
  // A manifest can mention all its input images without producing any.
  return !source.hasDeclaredFiles && source.text.includes(lowered) ? 60 : 0;
}

function bestSourceForMapping(mapping, sources) {
  let best = null;
  let bestScore = 0;
  for (const source of sources) {
    const score = scoreMappingForSource(mapping, source);
    if (
      score > bestScore
      || (score === bestScore && best && (
        Number(source.pinned) > Number(best.pinned)
        || (source.pinned === best.pinned && (source.depth < best.depth
          || (source.depth === best.depth && source.index < best.index)))
      ))
    ) {
      best = source;
      bestScore = score;
    }
  }
  // Older plans can leave filenames to the producer. Retain that inference
  // only when it cannot contradict a declared output contract.
  return best || (sources.length === 1 && !sources[0].hasDeclaredFiles ? sources[0] : null);
}

function promoteSplitTitle(title, group, offset) {
  const base = String(title || "Promote artifacts").trim();
  const names = group.mappings
    .map((mapping) => mappingBasename(mapping))
    .filter(Boolean);
  const suffix = names.length === 1 ? names[0] : `output dir ${offset + 1}`;
  return `${base} (${suffix})`.slice(0, 120);
}

export function routePromoteTaskByOutputDir(task, index, tasks, artifactDirAbs) {
  if (!task || task.job_type !== "promote" || task._split_promote_by_output_dir_done) return null;
  const mappings = Array.isArray(task.mappings) ? task.mappings.filter((mapping) => mapping && typeof mapping === "object") : [];
  if (mappings.length === 0) return null;

  const sources = artifactSourceCandidates(task, tasks);
  if (sources.length === 0) return null;
  if (sources.length === 1 && (!sources[0].hasDeclaredFiles || mappings.some((mapping) => scoreMappingForSource(mapping, sources[0]) > 0))) {
    const sourceDir = sources[0].sourceDir;
    if (sourceDir === normalizePromotePath(task.source_dir)) return null;
    return {
      normalizedTask: { ...task, source_dir: sourceDir, _split_promote_by_output_dir_done: true },
      reason: `scoped promote task "${task.title}" to artifact output ${sourceDir}`,
    };
  }

  const groupsBySourceIndex = new Map();
  const fallbackMappings = [];
  for (const mapping of mappings) {
    const source = bestSourceForMapping(mapping, sources);
    if (!source) {
      fallbackMappings.push(mapping);
      continue;
    }
    const group = groupsBySourceIndex.get(source.index) || {
      sourceIndex: source.index,
      sourceDir: source.sourceDir,
      mappings: [],
    };
    group.mappings.push(mapping);
    groupsBySourceIndex.set(source.index, group);
  }

  const groups = [];
  for (const source of sources) {
    const group = groupsBySourceIndex.get(source.index);
    if (group) groups.push(group);
  }
  if (fallbackMappings.length > 0) {
    groups.push({
      sourceIndex: null,
      sourceDir: normalizePromotePath(task.source_dir) || normalizePromotePath(artifactDirAbs) || sources[0].sourceDir,
      mappings: fallbackMappings,
    });
  }

  if (groups.length === 0) return null;
  if (groups.length === 1) {
    const [group] = groups;
    const currentSource = normalizePromotePath(task.source_dir);
    if (group.sourceDir && currentSource !== group.sourceDir) {
      return {
        normalizedTask: {
          ...task,
          source_dir: group.sourceDir,
          _split_promote_by_output_dir_done: true,
        },
        reason: `scoped promote task "${task.title}" to artifact output ${group.sourceDir}`,
      };
    }
    return null;
  }

  const originalDeps = translateDependenciesForSplit(task.depends_on_index, index, groups.length);
  const translatedSourceIndexes = groups
    .map((group) => group.sourceIndex)
    .filter(Number.isInteger)
    .map((sourceIndex) => sourceIndex > index ? sourceIndex + groups.length - 1 : sourceIndex);
  const sourceIndexes = new Set(translatedSourceIndexes);
  const sharedDeps = originalDeps.filter((depIdx) => !sourceIndexes.has(depIdx));
  const splitTasks = [];
  for (let offset = 0; offset < groups.length; offset++) {
    const group = groups[offset];
    const depSet = new Set(sharedDeps);
    if (Number.isInteger(group.sourceIndex)) {
      depSet.add(group.sourceIndex > index ? group.sourceIndex + groups.length - 1 : group.sourceIndex);
    } else {
      for (const depIdx of originalDeps) depSet.add(depIdx);
    }
    // Split promotes share a destination lane, which already serializes their
    // writes; chaining them by dependency only made every later install wait
    // on the repair of an earlier set's missing images.
    splitTasks.push({
      ...task,
      title: promoteSplitTitle(task.title, group, offset),
      source_dir: group.sourceDir,
      mappings: group.mappings,
      depends_on_index: [...depSet].filter((depIdx) => depIdx !== index + offset),
      _split_promote_by_output_dir_done: true,
    });
  }

  return {
    splitTasks,
    finalIndex: index + splitTasks.length - 1,
    reason: `split promote task "${task.title}" by artifact output directory (${splitTasks.length} promote jobs)`,
  };
}

function buildImageSplitPieces(task, imageFiles, artifactDirAbs, sourceTaskIndex = null) {
  const usedNames = new Set();
  const mappedDestinations = new Set();
  const artifactFiles = [];
  const promoteMappings = [];
  const imageLines = [];

  const normalizedImageFiles = uniqueNormalizedPlannerPaths(imageFiles);
  const repoImageFiles = [];
  const artifactOnlyImageFiles = [];
  for (const normalized of normalizedImageFiles) {
    if (isArtifactScopedPath(normalized, artifactDirAbs) || !normalized.includes("/")) {
      artifactOnlyImageFiles.push(normalized);
    } else {
      repoImageFiles.push(normalized);
    }
  }

  for (const normalized of repoImageFiles) {
    const resolvedDestination = resolveRepoImageDestination(normalized, task);
    if (mappedDestinations.has(resolvedDestination)) continue;
    mappedDestinations.add(resolvedDestination);
    const artifactName = artifactBasenameForRepoImage(resolvedDestination, usedNames);
    artifactFiles.push(artifactName);
    promoteMappings.push({ pattern: artifactName, dest: resolvedDestination });
    imageLines.push(`- ${artifactName} -> ${resolvedDestination}`);
  }

  for (const normalized of artifactOnlyImageFiles) {
    const artifactName = path.posix.basename(normalized);
    if (!artifactName || usedNames.has(artifactName)) continue;
    usedNames.add(artifactName);
    artifactFiles.push(artifactName);
    imageLines.push(`- ${artifactName}`);
  }

  const hasNamedOutputs = artifactFiles.length > 0;
  const imageOutputLines = imageLines.length > 0
    ? imageLines
    : ["- Generate the requested image deliverable(s), write them under output_root, and manifest the file names."];
  const imageTask = {
    ...task,
    title: `Generate images for: ${task.title}`.slice(0, 120),
    job_type: "artificer",
    task_mode: "image",
    needs_image_generation: true,
    files_to_modify: [],
    files_to_create: artifactFiles,
    files_to_delete: [],
    output_root: artifactDirAbs,
    create_roots: [artifactDirAbs],
    depends_on_index: [],
    success_criteria: hasNamedOutputs
      ? [`Generated image artifact file(s): ${artifactFiles.join(", ")}`]
      : ["Generated requested image artifact deliverable(s) under output_root"],
    task_spec: [
      task.task_spec || task.instructions || "",
      "",
      "File-kind split: generate the image asset(s) as artifact output. Do not edit repo code in this job.",
      "Real image generation is required: call generate_image for the requested visuals. Do not hand-author SVG or substitute text/vector markup.",
      "Image outputs:",
      ...imageOutputLines,
    ].filter(Boolean).join("\n"),
    _file_kind_split_done: true,
  };

  const promoteTask = promoteMappings.length > 0
    ? {
        title: `Promote images for: ${task.title}`.slice(0, 120),
        job_type: "promote",
        mappings: promoteMappings,
        depends_on_index: [],
        ...(Number.isInteger(sourceTaskIndex) ? { _split_promote_source_index: sourceTaskIndex } : {}),
        _file_kind_split_done: true,
      }
    : null;

  return { imageTask, promoteTask };
}

export function splitTaskByCreateFileKind(task, index, artifactDirAbs, { taskMode, normalizedJobType, wiMode = "build" } = {}) {
  if (!task || task._file_kind_split_done || task.job_type === "human_input" || task.job_type === "promote") return null;
  const pathOnlyIsIntent = taskMode === "image" || !!task.needs_image_generation;
  const normalizedImageTask = pathOnlyIsIntent
    ? normalizeExplicitImageGenerationTask(task)
    : { task, replacements: [] };
  const routedTask = normalizedImageTask.task;
  const replacements = normalizedImageTask.replacements;
  const summary = getCreateFileKindSummary(routedTask, artifactDirAbs);
  // A structural generation signal is task_mode image / needs_image_generation
  // (the compiler's guarded wording inference sets it before this split) or
  // an explicitly image-mode work item.
  const structuralImageIntent = pathOnlyIsIntent || wiMode === "image";
  // A dev task may write a raster it fetches, converts or packs. Only a
  // structural signal turns its repo-path images into generate_image
  // outputs; artifact-scoped and bare names keep path-based routing.
  const repoRastersAreCode = normalizedJobType === "dev" && !structuralImageIntent;
  // Without a structural signal, a task whose text sources its rasters
  // (download, fetch, copy from ...) or disclaims generating them produces
  // no generate_image output, whatever its job type or raster paths.
  const rastersAreSourced = !structuralImageIntent && disclaimsImageGeneration(routedTask);
  const generatedImageFiles = rastersAreSourced
    ? []
    : repoRastersAreCode
      ? summary.imageFiles.filter((file) => isArtifactScopedPath(file, artifactDirAbs) || !file.includes("/"))
      : summary.imageFiles;
  // Prose alone adds no image output here. The compiler's inference already
  // read the wording under its guards (repo bindings, existing-asset and
  // documentation references, sourced rasters); re-reading it here would
  // bypass them, e.g. "create the dataset keyed to the icon manifest".
  const requestedImageGenerationOutput = structuralImageIntent
    && hasRequestedImageGenerationOutput(routedTask, { pathOnlyIsIntent });
  const requestedImageOutputs = requestedImageGenerationOutput
    ? collectRequestedImageOutputs(routedTask).map(generatedRasterPath)
    : [];
  if (summary.createFiles.length === 0 && !requestedImageGenerationOutput) return null;

  const filesToModify = Array.isArray(routedTask.files_to_modify) ? routedTask.files_to_modify : [];
  const filesToDelete = Array.isArray(routedTask.files_to_delete) ? routedTask.files_to_delete : [];
  const hasRepoEdits = filesToModify.length > 0 || filesToDelete.length > 0;
  const nonImageCreateFiles = summary.createFiles.filter((file) => !generatedImageFiles.includes(file));
  const hasCodeOutputs = summary.codeFiles.length > 0;
  const imageFilesForSplit = generatedImageFiles.length > 0 ? generatedImageFiles : requestedImageOutputs;
  const hasImageOutputs = imageFilesForSplit.length > 0 || requestedImageGenerationOutput;

  if (!hasImageOutputs) {
    if (hasCodeOutputs && (normalizedJobType !== "dev" || taskMode !== "code" || task.output_root || task.needs_image_generation)) {
      return {
        normalizedTask: {
          ...routedTask,
          job_type: "dev",
          task_mode: "code",
          needs_image_generation: false,
          output_root: null,
          create_roots: [],
          _file_kind_split_done: true,
        },
        replacements,
        reason: `source-file output(s) require dev/code: ${summary.codeFiles.join(", ")}`,
      };
    }
    return null;
  }

  const shouldSplit =
    summary.repoImageFiles.some((file) => generatedImageFiles.includes(file))
    || hasCodeOutputs
    || hasRepoEdits
    || nonImageCreateFiles.length > 0;

  if (!shouldSplit) {
    if (normalizedJobType !== "artificer" || taskMode !== "image" || !routedTask.needs_image_generation || routedTask !== task) {
      return {
        normalizedTask: {
          ...routedTask,
          job_type: "artificer",
          task_mode: "image",
          needs_image_generation: true,
          output_root: routedTask.output_root || artifactDirAbs,
          create_roots: Array.isArray(routedTask.create_roots) && routedTask.create_roots.length > 0
            ? routedTask.create_roots
            : [routedTask.output_root || artifactDirAbs],
          task_spec: [
            routedTask.task_spec || routedTask.instructions || "",
            "",
            "Real image generation is required: call generate_image for the requested visuals. Do not hand-author SVG or substitute text/vector markup.",
          ].filter(Boolean).join("\n"),
          _file_kind_split_done: true,
        },
        replacements,
        reason: `image output(s) require artificer/image: ${(imageFilesForSplit.length > 0 ? imageFilesForSplit : ["requested image output"]).join(", ")}`,
      };
    }
    return null;
  }

  const { imageTask, promoteTask } = buildImageSplitPieces(routedTask, imageFilesForSplit, artifactDirAbs, index);
  const hasDownstreamCodeSplit = hasCodeOutputs || hasRepoEdits || nonImageCreateFiles.length > 0;
  const splitTaskCount = 1 + (promoteTask ? 1 : 0) + (hasDownstreamCodeSplit ? 1 : 0);
  const originalDependencies = translateDependenciesForSplit(
    routedTask.depends_on_index,
    index,
    splitTaskCount,
  );
  imageTask.depends_on_index = originalDependencies;
  const splitTasks = [imageTask];
  const imageDependencyIndex = index;
  let finalDependencyIndex = imageDependencyIndex;
  if (promoteTask) {
    promoteTask.depends_on_index = [imageDependencyIndex];
    splitTasks.push(promoteTask);
    finalDependencyIndex = index + splitTasks.length - 1;
  }

  if (hasDownstreamCodeSplit) {
    const devCreateFiles = nonImageCreateFiles;
    const artifactOnly = !hasRepoEdits && devCreateFiles.length > 0
      && devCreateFiles.every((file) => isArtifactScopedPath(file, artifactDirAbs));
    const devTask = {
      ...routedTask,
      title: `Code changes for: ${routedTask.title}`.slice(0, 120),
      job_type: artifactOnly ? "artificer" : "dev",
      task_mode: artifactOnly ? "report" : "code",
      needs_image_generation: false,
      output_root: artifactOnly ? (routedTask.output_root || artifactDirAbs) : null,
      files_to_create: devCreateFiles,
      create_roots: artifactOnly ? [routedTask.output_root || artifactDirAbs] : [],
      depends_on_index: [...new Set([...originalDependencies, finalDependencyIndex])],
      task_spec: [
        routedTask.task_spec || routedTask.instructions || "",
        "",
        "File-kind split: image outputs are generated/promoted by prerequisite jobs. Do not create or edit these image files in this dev job:",
        ...(imageFilesForSplit.length > 0
          ? imageFilesForSplit.map((file) => `- ${file}`)
          : ["- requested image deliverable(s) from the prerequisite image job"]),
      ].filter(Boolean).join("\n"),
      // The images this task's prerequisites produce: a consumer that names
      // one depends on this task, the split's last piece (plannerDependencyKind).
      _split_image_files: [...new Set([
        ...imageFilesForSplit,
        ...(promoteTask?.mappings || []).map((mapping) => mapping?.dest).filter(Boolean),
      ])],
      _file_kind_split_done: true,
    };
    splitTasks.push(devTask);
  }

  return {
    splitTasks,
    finalIndex: index + splitTasks.length - 1,
    replacements,
    reason: `split mixed create scope by requested output (images: ${imageFilesForSplit.length || 1}, non-images: ${nonImageCreateFiles.length}, repo edits: ${filesToModify.length + filesToDelete.length})`,
  };
}
