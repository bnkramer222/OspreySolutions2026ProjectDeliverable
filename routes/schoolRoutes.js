// ROUTES - Schools & sites (mounted at /schools in app.js, login required)
const express = require("express");
const router = express.Router();
const controller = require("../controllers/schoolController");

router.get("/", controller.index);
router.post("/", controller.create);
router.post("/:id(\\d+)", controller.update);
router.post("/:id(\\d+)/alias", controller.addAlias);
router.post("/:id(\\d+)/alias/delete", controller.removeAlias);
router.post("/:id(\\d+)/merge", controller.merge);

module.exports = router;
