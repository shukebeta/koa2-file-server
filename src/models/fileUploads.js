/**
 * Sequelize model for the externally-created FileUpload attribution table.
 * HappyNotes.Api owns the migration; this model is intentionally not synced.
 */
module.exports = function defineFileUploads(sequelize, DataTypes) {
  const fileUploads = sequelize.define('fileUploads', {
    id: {
      type: DataTypes.BIGINT,
      allowNull: false,
      primaryKey: true,
      autoIncrement: true,
      field: 'Id'
    },
    fileId: {
      type: DataTypes.BIGINT,
      allowNull: false,
      field: 'FileId'
    },
    userId: {
      type: DataTypes.BIGINT,
      allowNull: false,
      field: 'UserId'
    },
    uploadCount: {
      type: DataTypes.INTEGER,
      allowNull: false,
      field: 'UploadCount'
    },
    createdAt: {
      type: DataTypes.BIGINT,
      allowNull: true,
      field: 'CreatedAt'
    },
    updatedAt: {
      type: DataTypes.BIGINT,
      allowNull: true,
      field: 'UpdatedAt'
    }
  }, {
    tableName: 'FileUpload',
    timestamps: false,
    indexes: [
      {
        unique: true,
        fields: ['fileId', 'userId']
      }
    ]
  });

  fileUploads.associate = (models) => {
    if (!models.files) {
      return;
    }

    fileUploads.belongsTo(models.files, {
      foreignKey: 'fileId',
      targetKey: 'id',
      as: 'file'
    });
    models.files.hasMany(fileUploads, {
      foreignKey: 'fileId',
      sourceKey: 'id',
      as: 'fileUploads'
    });
  };

  return fileUploads;
};
