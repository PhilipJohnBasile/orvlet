extends CharacterBody2D

const SPEED = 200.0

func _physics_process(delta):
	var direction = Input.get_axis("ui_left", "ui_right")
	velocity.x = direction * SPEED
	# Seeded defect: velocity is set but the body is never moved, so the player stays frozen.
