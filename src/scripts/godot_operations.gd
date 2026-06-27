#!/usr/bin/env -S godot --headless --script
# Based on @coding-solo/godot-mcp by Solomon Elias
# https://github.com/Coding-Solo/godot-mcp
# Extended with: set_script, remove_node, get_scene_tree, set_node_property, get_node_type
extends SceneTree

var debug_mode = false

func _init():
	var args = OS.get_cmdline_args()
	debug_mode = "--debug-godot" in args

	var script_index = args.find("--script")
	if script_index == -1:
		log_error("Could not find --script argument")
		quit(1)

	var operation_index = script_index + 2
	var params_index = script_index + 3

	if args.size() <= params_index:
		log_error("Usage: godot --headless --script godot_operations.gd <operation> <json_params>")
		quit(1)

	log_debug("Args: " + str(args))

	var operation = args[operation_index]
	var params_json = args[params_index]

	log_info("Operation: " + operation)
	log_debug("Params: " + params_json)

	var json = JSON.new()
	var error = json.parse(params_json)
	var params = json.get_data() if error == OK else null

	if not params:
		log_error("Failed to parse JSON: " + params_json)
		quit(1)

	match operation:
		"create_scene": create_scene(params)
		"add_node": add_node(params)
		"remove_node": remove_node(params)
		"get_scene_tree": get_scene_tree(params)
		"load_sprite": load_sprite(params)
		"export_mesh_library": export_mesh_library(params)
		"save_scene": save_scene(params)
		"set_script": set_script(params)
		"set_node_property": set_node_property(params)
		"get_node_type": get_node_type(params)
		"get_uid": get_uid(params)
		"resave_resources": resave_resources(params)
		_:
			log_error("Unknown operation: " + operation)
			quit(1)

	quit()

# =====================================================
# Logging
# =====================================================

func log_debug(message):
	if debug_mode: print("[DEBUG] " + message)

func log_info(message):
	print("[INFO] " + message)

func log_error(message):
	printerr("[ERROR] " + message)

# =====================================================
# Helpers
# =====================================================

func instantiate_class(name_of_class):
	if name_of_class.is_empty():
		return null

	if ClassDB.class_exists(name_of_class):
		if ClassDB.can_instantiate(name_of_class):
			return ClassDB.instantiate(name_of_class)
		return null

	var script = get_script_by_name(name_of_class)
	if script is GDScript:
		return script.new()
	return null

func get_script_by_name(name_of_class):
	if ResourceLoader.exists(name_of_class, "Script"):
		return load(name_of_class)

	var global_classes = ProjectSettings.get_global_class_list()
	for gc in global_classes:
		if gc["class"] == name_of_class:
			return load(gc["path"])
	return null

func ensure_res_path(path):
	if not path.begins_with("res://"):
		return "res://" + path
	return path

func find_files(path, extension):
	var files = []
	var dir = DirAccess.open(path)
	if dir:
		dir.list_dir_begin()
		var file_name = dir.get_next()
		while file_name != "":
			if dir.current_is_dir() and not file_name.begins_with("."):
				files.append_array(find_files(path + file_name + "/", extension))
			elif file_name.ends_with(extension):
				files.append(path + file_name)
			file_name = dir.get_next()
	return files

# =====================================================
# Operations
# =====================================================

func create_scene(params):
	var scene_path = ensure_res_path(params.scene_path)
	var root_node_type = params.root_node_type if params.has("root_node_type") else "Node2D"

	var scene_root = instantiate_class(root_node_type)
	if not scene_root:
		log_error("Failed to instantiate: " + root_node_type)
		quit(1)

	scene_root.name = "root"
	scene_root.owner = scene_root

	var packed_scene = PackedScene.new()
	var result = packed_scene.pack(scene_root)
	if result != OK:
		log_error("Failed to pack scene: " + str(result))
		quit(1)

	# Ensure directory exists
	var scene_dir = scene_path.get_base_dir()
	if scene_dir != "res://":
		var dir = DirAccess.open("res://")
		if dir:
			var rel_dir = scene_dir.substr(6)
			if not dir.dir_exists(rel_dir):
				dir.make_dir_recursive(rel_dir)

	var save_error = ResourceSaver.save(packed_scene, scene_path)
	if save_error == OK:
		print("Scene created successfully at: " + params.scene_path)
	else:
		log_error("Failed to save scene: " + str(save_error))
		quit(1)

func add_node(params):
	var scene_path = ensure_res_path(params.scene_path)
	if not FileAccess.file_exists(scene_path):
		log_error("Scene not found: " + scene_path)
		quit(1)

	var scene = load(scene_path)
	if not scene:
		log_error("Failed to load scene: " + scene_path)
		quit(1)

	var scene_root = scene.instantiate()

	var parent_path = params.parent_node_path if params.has("parent_node_path") else "root"
	var parent = scene_root
	if parent_path != "root":
		parent = scene_root.get_node(parent_path.replace("root/", ""))
		if not parent:
			log_error("Parent node not found: " + parent_path)
			quit(1)

	var new_node = instantiate_class(params.node_type)
	if not new_node:
		log_error("Failed to instantiate: " + params.node_type)
		quit(1)

	new_node.name = params.node_name

	if params.has("properties"):
		for prop in params.properties:
			new_node.set(prop, params.properties[prop])

	parent.add_child(new_node)
	new_node.owner = scene_root

	var packed_scene = PackedScene.new()
	if packed_scene.pack(scene_root) != OK:
		log_error("Failed to pack scene after adding node")
		quit(1)

	if ResourceSaver.save(packed_scene, scene_path) == OK:
		print("Node '" + params.node_name + "' of type '" + params.node_type + "' added successfully")
	else:
		log_error("Failed to save scene")
		quit(1)

func remove_node(params):
	var scene_path = ensure_res_path(params.scene_path)
	if not FileAccess.file_exists(scene_path):
		log_error("Scene not found: " + scene_path)
		quit(1)

	var scene = load(scene_path)
	if not scene:
		log_error("Failed to load scene: " + scene_path)
		quit(1)

	var scene_root = scene.instantiate()

	var node_path_str = params.node_path
	if node_path_str.begins_with("root/"):
		node_path_str = node_path_str.substr(5)
	if node_path_str == "":
		log_error("Cannot remove root node")
		quit(1)

	var node = scene_root.get_node(node_path_str)
	if not node:
		log_error("Node not found: " + params.node_path)
		quit(1)

	var node_name = node.name
	node.queue_free()
	scene_root.notification(SceneTree.NOTIFICATION_ENTER_TREE)

	var packed_scene = PackedScene.new()
	if packed_scene.pack(scene_root) != OK:
		log_error("Failed to pack scene after removing node")
		quit(1)

	if ResourceSaver.save(packed_scene, scene_path) == OK:
		print("Node '" + node_name + "' at '" + params.node_path + "' removed successfully")
	else:
		log_error("Failed to save scene")
		quit(1)

func get_scene_tree(params):
	var scene_path = ensure_res_path(params.scene_path)
	if not FileAccess.file_exists(scene_path):
		log_error("Scene not found: " + scene_path)
		quit(1)

	var scene = load(scene_path)
	if not scene:
		log_error("Failed to load scene: " + scene_path)
		quit(1)

	var scene_root = scene.instantiate()
	var tree_data = build_tree_data(scene_root, true)

	var result = {
		"scene": params.scene_path,
		"root": tree_data
	}
	print(JSON.stringify(result, "  "))

func build_tree_data(node, is_root):
	var data = {
		"name": node.name,
		"type": node.get_class(),
	}

	if node.get_script():
		var script = node.get_script()
		if script:
			data["script"] = script.resource_path if script.resource_path else str(script)

	# Get exported properties
	var properties = {}
	for prop in node.get_property_list():
		if prop["usage"] & PROPERTY_USAGE_SCRIPT_VARIABLE:
			properties[prop["name"]] = node.get(prop["name"])
	if not properties.is_empty():
		data["properties"] = properties

	var children = []
	for child in node.get_children():
		children.append(build_tree_data(child, false))
	if not children.is_empty():
		data["children"] = children

	return data

func load_sprite(params):
	var scene_path = ensure_res_path(params.scene_path)
	var texture_path = ensure_res_path(params.texture_path)

	if not FileAccess.file_exists(scene_path):
		log_error("Scene not found: " + scene_path)
		quit(1)

	var scene = load(scene_path)
	if not scene:
		log_error("Failed to load scene: " + scene_path)
		quit(1)

	var scene_root = scene.instantiate()

	var node_path = params.node_path
	if node_path.begins_with("root/"):
		node_path = node_path.substr(5)

	var sprite_node = scene_root if node_path == "" else scene_root.get_node(node_path)
	if not sprite_node:
		log_error("Node not found: " + params.node_path)
		quit(1)

	if not (sprite_node is Sprite2D or sprite_node is Sprite3D or sprite_node is TextureRect):
		log_error("Node is not sprite-compatible: " + sprite_node.get_class())
		quit(1)

	var texture = load(texture_path)
	if not texture:
		log_error("Failed to load texture: " + texture_path)
		quit(1)

	sprite_node.texture = texture

	var packed_scene = PackedScene.new()
	if packed_scene.pack(scene_root) != OK:
		log_error("Failed to pack scene")
		quit(1)

	if ResourceSaver.save(packed_scene, scene_path) == OK:
		print("Sprite loaded successfully with texture: " + texture_path)
	else:
		log_error("Failed to save scene")
		quit(1)

func export_mesh_library(params):
	var scene_path = ensure_res_path(params.scene_path)
	var output_path = ensure_res_path(params.output_path)

	if not FileAccess.file_exists(scene_path):
		log_error("Scene not found: " + scene_path)
		quit(1)

	var scene = load(scene_path)
	if not scene:
		log_error("Failed to load scene: " + scene_path)
		quit(1)

	var scene_root = scene.instantiate()
	var mesh_library = MeshLibrary.new()

	var mesh_item_names = params.mesh_item_names if params.has("mesh_item_names") else []
	var item_id = 0

	for child in scene_root.get_children():
		if not mesh_item_names.is_empty() and not (child.name in mesh_item_names):
			continue

		var mesh_instance = null
		if child is MeshInstance3D:
			mesh_instance = child
		else:
			for descendant in child.get_children():
				if descendant is MeshInstance3D:
					mesh_instance = descendant
					break

		if mesh_instance and mesh_instance.mesh:
			mesh_library.create_item(item_id)
			mesh_library.set_item_name(item_id, child.name)
			mesh_library.set_item_mesh(item_id, mesh_instance.mesh)
			mesh_library.set_item_preview(item_id, mesh_instance.mesh)

			for collision_child in child.get_children():
				if collision_child is CollisionShape3D and collision_child.shape:
					mesh_library.set_item_shapes(item_id, [collision_child.shape])
					break

			item_id += 1

	if item_id > 0:
		var dir = DirAccess.open("res://")
		var output_dir = output_path.get_base_dir()
		if output_dir != "res://" and dir and not dir.dir_exists(output_dir.substr(6)):
			dir.make_dir_recursive(output_dir.substr(6))

		if ResourceSaver.save(mesh_library, output_path) == OK:
			print("MeshLibrary exported successfully with " + str(item_id) + " items to: " + params.output_path)
		else:
			log_error("Failed to save MeshLibrary")
			quit(1)
	else:
		log_error("No valid meshes found in the scene")
		quit(1)

func save_scene(params):
	var scene_path = ensure_res_path(params.scene_path)
	if not FileAccess.file_exists(scene_path):
		log_error("Scene not found: " + scene_path)
		quit(1)

	var scene = load(scene_path)
	if not scene:
		log_error("Failed to load scene: " + scene_path)
		quit(1)

	var scene_root = scene.instantiate()
	var save_path = params.new_path if params.has("new_path") else scene_path
	if params.has("new_path") and not save_path.begins_with("res://"):
		save_path = "res://" + save_path

	var packed_scene = PackedScene.new()
	if packed_scene.pack(scene_root) != OK:
		log_error("Failed to pack scene")
		quit(1)

	if ResourceSaver.save(packed_scene, save_path) == OK:
		print("Scene saved successfully to: " + save_path)
	else:
		log_error("Failed to save scene")
		quit(1)

# =====================================================
# Script Operations
# =====================================================

func set_script(params):
	var scene_path = ensure_res_path(params.scene_path)
	var script_path = ensure_res_path(params.script_path)

	if not FileAccess.file_exists(scene_path):
		log_error("Scene not found: " + scene_path)
		quit(1)

	if not ResourceLoader.exists(script_path):
		log_error("Script not found: " + script_path)
		quit(1)

	var script = load(script_path)
	if not script:
		log_error("Failed to load script: " + script_path)
		quit(1)

	var scene = load(scene_path)
	if not scene:
		log_error("Failed to load scene: " + scene_path)
		quit(1)

	var scene_root = scene.instantiate()

	var node_path = params.node_path
	if node_path.begins_with("root/"):
		node_path = node_path.substr(5)
	if node_path == "":
		# Attaching to root
		scene_root.set_script(script)
	else:
		var node = scene_root.get_node(node_path)
		if not node:
			log_error("Node not found: " + params.node_path)
			quit(1)
		node.set_script(script)

	var packed_scene = PackedScene.new()
	if packed_scene.pack(scene_root) != OK:
		log_error("Failed to pack scene after attaching script")
		quit(1)

	if ResourceSaver.save(packed_scene, scene_path) == OK:
		print("Script '" + script_path + "' attached to node at '" + params.node_path + "' in scene '" + params.scene_path + "'")
	else:
		log_error("Failed to save scene")
		quit(1)

# =====================================================
# Node Property Operations
# =====================================================

func set_node_property(params):
	var scene_path = ensure_res_path(params.scene_path)
	if not FileAccess.file_exists(scene_path):
		log_error("Scene not found: " + scene_path)
		quit(1)

	var scene = load(scene_path)
	if not scene:
		log_error("Failed to load scene: " + scene_path)
		quit(1)

	var scene_root = scene.instantiate()

	var node_path = params.node_path
	if node_path.begins_with("root/"):
		node_path = node_path.substr(5)

	var node = scene_root if node_path == "" else scene_root.get_node(node_path)
	if not node:
		log_error("Node not found: " + params.node_path)
		quit(1)

	var property_name = params.property_name
	var property_value = params.property_value

	# Handle special type conversions
	if property_name == "position" and typeof(property_value) == TYPE_ARRAY:
		var arr = property_value
		if arr.size() >= 2:
			property_value = Vector2(arr[0], arr[1])
		if arr.size() >= 3:
			property_value = Vector3(arr[0], arr[1], arr[2])
	elif property_name == "scale" and typeof(property_value) == TYPE_ARRAY:
		var arr = property_value
		if arr.size() >= 2:
			property_value = Vector2(arr[0], arr[1])
		if arr.size() >= 3:
			property_value = Vector3(arr[0], arr[1], arr[2])
	elif property_name == "rotation" and typeof(property_value) == TYPE_ARRAY:
		var arr = property_value
		if arr.size() == 1:
			property_value = arr[0]
		elif arr.size() >= 3:
			property_value = Vector3(arr[0], arr[1], arr[2])
	elif property_name == "modulate" and typeof(property_value) == TYPE_STRING:
		var color = Color(property_value)
		if color.get_alpha() >= 0.0:
			property_value = color

	if node.has_method("_set_property"):
		node._set_property(property_name, property_value)
	elif node.has(property_name):
		node.set(property_name, property_value)
	else:
		log_error("Property '" + property_name + "' not found on node '" + node.name + "'")
		quit(1)

	var packed_scene = PackedScene.new()
	if packed_scene.pack(scene_root) != OK:
		log_error("Failed to pack scene")
		quit(1)

	if ResourceSaver.save(packed_scene, scene_path) == OK:
		print("Property '" + property_name + "' set to '" + str(property_value) + "' on node '" + params.node_path + "'")
	else:
		log_error("Failed to save scene")
		quit(1)

func get_node_type(params):
	var scene_path = ensure_res_path(params.scene_path)
	if not FileAccess.file_exists(scene_path):
		log_error("Scene not found: " + scene_path)
		quit(1)

	var scene = load(scene_path)
	if not scene:
		log_error("Failed to load scene: " + scene_path)
		quit(1)

	var scene_root = scene.instantiate()

	var node_path = params.node_path
	if node_path.begins_with("root/"):
		node_path = node_path.substr(5)

	var node = scene_root if node_path == "" else scene_root.get_node(node_path)
	if not node:
		log_error("Node not found: " + params.node_path)
		quit(1)

	print("Node type: " + node.get_class())

# =====================================================
# UID Operations
# =====================================================

func get_uid(params):
	var file_path = ensure_res_path(params.file_path)

	if not FileAccess.file_exists(file_path):
		log_error("File not found: " + file_path)
		quit(1)

	var uid_path = file_path + ".uid"
	var f = FileAccess.open(uid_path, FileAccess.READ)

	var result = {
		"file": file_path,
		"absolutePath": ProjectSettings.globalize_path(file_path),
	}

	if f:
		result["uid"] = f.get_as_text().strip_edges()
		result["exists"] = true
		f.close()
	else:
		result["exists"] = false
		result["message"] = "UID file does not exist for this file"

	print(JSON.stringify(result))

func resave_resources(params):
	var project_path = "res://"
	if params.has("project_path"):
		project_path = ensure_res_path(params.project_path)
		if not project_path.ends_with("/"):
			project_path += "/"

	var scenes = find_files(project_path, ".tscn")
	var success_count = 0
	var error_count = 0

	for scene_path in scenes:
		if not FileAccess.file_exists(scene_path):
			error_count += 1
			continue
		var scene = load(scene_path)
		if scene:
			if ResourceSaver.save(scene, scene_path) == OK:
				success_count += 1
			else:
				error_count += 1
		else:
			error_count += 1

	var scripts = find_files(project_path, ".gd") + find_files(project_path, ".shader") + find_files(project_path, ".gdshader")
	var missing_uids = 0
	var generated_uids = 0

	for script_path in scripts:
		var uid_path = script_path + ".uid"
		if not FileAccess.file_exists(uid_path):
			missing_uids += 1
			var res = load(script_path)
			if res:
				if ResourceSaver.save(res, script_path) == OK:
					generated_uids += 1

	print("Resave complete: " + str(success_count) + " scenes saved, " + str(error_count) + " errors, " + str(generated_uids) + "/" + str(missing_uids) + " UIDs generated")
